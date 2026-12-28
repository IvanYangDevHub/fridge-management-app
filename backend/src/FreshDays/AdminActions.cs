using Npgsql;

namespace FreshDays;

/// <summary>
/// Low-risk support actions for system administrators. Each runs in one transaction that writes its audit record
/// only when it actually changed something, so a repeated or concurrent second request leaves no extra record.
/// Audit summaries name people and households but never inventory or shopping content, tokens or LINE user IDs.
/// </summary>
internal sealed class AdminActions(NpgsqlDataSource source, TimeProvider clock)
{
    public Task<IResult> RevokeSessions(SessionUser actor, Guid userId, CancellationToken ct) =>
        Run(actor, ct, async (transaction, now) =>
        {
            if (await Scalar(transaction, "SELECT email FROM users WHERE id = @id FOR KEY SHARE;", userId, now, ct)
                is not string email)
                return Results.NotFound();

            // Expired sessions are removed too, but only sessions that still worked count as revoked.
            var revokedCount = (long)(await Scalar(transaction, """
                WITH revoked AS (DELETE FROM app_sessions WHERE user_id = @id RETURNING expires_at)
                SELECT count(*) FILTER (WHERE expires_at > @now) FROM revoked;
                """, userId, now, ct))!;
            if (revokedCount > 0)
                await Audit(transaction, actor, "revoke_user_sessions", "user", userId,
                    $"撤銷使用者 {email} 的 {revokedCount} 個登入工作階段。", now, ct);
            return Results.Ok(new { revokedCount });
        });

    public Task<IResult> RevokeMcpToken(SessionUser actor, Guid tokenId, CancellationToken ct) =>
        Run(actor, ct, async (transaction, now) =>
        {
            var token = await Single(transaction, """
                SELECT token.revoked_at IS NOT NULL, token.name, users.email, households.name
                FROM mcp_api_tokens AS token
                JOIN users ON users.id = token.user_id
                JOIN households ON households.id = token.household_id
                WHERE token.id = @id
                FOR UPDATE OF token;
                """, tokenId, reader => (Revoked: reader.GetBoolean(0), Name: reader.GetString(1),
                Owner: reader.GetString(2), Household: reader.GetString(3)), ct);
            if (token is not { } found)
                return Results.NotFound();
            if (found.Revoked)
                return AlreadyRevoked();

            await Scalar(transaction, "UPDATE mcp_api_tokens SET revoked_at = @now WHERE id = @id;", tokenId, now, ct);
            await Audit(transaction, actor, "revoke_mcp_token", "mcp_token", tokenId,
                $"撤銷 {found.Owner} 在家庭「{found.Household}」的 MCP Token「{found.Name}」。", now, ct);
            return Revoked();
        });

    public Task<IResult> RevokeOAuthGrant(SessionUser actor, Guid grantId, CancellationToken ct) =>
        Run(actor, ct, async (transaction, now) =>
        {
            var grant = await Single(transaction, """
                SELECT grants.household_id, grants.user_id, client.client_name, users.email, households.name
                FROM (
                    SELECT household_id, user_id, client_id FROM oauth_authorization_codes WHERE grant_id = @id
                    UNION ALL SELECT household_id, user_id, client_id FROM oauth_access_tokens WHERE grant_id = @id
                    UNION ALL SELECT household_id, user_id, client_id FROM oauth_refresh_tokens WHERE grant_id = @id
                ) AS grants
                JOIN oauth_clients AS client ON client.client_id = grants.client_id
                JOIN users ON users.id = grants.user_id
                JOIN households ON households.id = grants.household_id
                LIMIT 1;
                """, grantId, reader => (Actor: new HouseholdActor(reader.GetGuid(0), reader.GetGuid(1)),
                Client: reader.GetString(2), Owner: reader.GetString(3), Household: reader.GetString(4)), ct);
            if (grant is not { } found)
                return Results.NotFound();
            if (await OAuthServer.RevokeWholeGrant(transaction, found.Actor, grantId, now, ct) == 0)
                return AlreadyRevoked();

            await Audit(transaction, actor, "revoke_oauth_grant", "oauth_grant", grantId,
                $"撤銷 {found.Owner} 在家庭「{found.Household}」授權給「{found.Client}」的 OAuth 存取。", now, ct);
            return Revoked();
        });

    public Task<IResult> RevokeInvitation(SessionUser actor, Guid invitationId, CancellationToken ct) =>
        Run(actor, ct, async (transaction, now) =>
        {
            var invitation = await Single(transaction, """
                SELECT invitation.redeemed_at IS NOT NULL, invitation.revoked_at IS NOT NULL, invitation.email,
                    households.name
                FROM household_invitations AS invitation JOIN households ON households.id = invitation.household_id
                WHERE invitation.id = @id
                FOR UPDATE OF invitation;
                """, invitationId, reader => (Accepted: reader.GetBoolean(0), Revoked: reader.GetBoolean(1),
                Email: reader.GetString(2), Household: reader.GetString(3)), ct);
            if (invitation is not { } found)
                return Results.NotFound();
            if (found.Accepted)
                return Results.Conflict();
            if (found.Revoked)
                return AlreadyRevoked();

            await Scalar(transaction, "UPDATE household_invitations SET revoked_at = @now WHERE id = @id;", invitationId,
                now, ct);
            await Audit(transaction, actor, "revoke_invitation", "invitation", invitationId,
                $"撤銷家庭「{found.Household}」寄給 {found.Email} 的邀請。", now, ct);
            return Revoked();
        });

    private static IResult Revoked() => Results.Ok(new { revoked = true, alreadyRevoked = false });

    private static IResult AlreadyRevoked() => Results.Ok(new { revoked = true, alreadyRevoked = true });

    /// <summary>
    /// Runs an action in a transaction that first takes a key-share lock on the administrator, so the audit record's
    /// reference to them is locked before any target row, and a concurrent deletion of the administrator's account
    /// waits instead of deadlocking.
    /// </summary>
    private async Task<IResult> Run(SessionUser actor, CancellationToken ct,
        Func<NpgsqlTransaction, DateTimeOffset, Task<IResult>> action)
    {
        await using var connection = await source.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await using var lockActor = Command(transaction, "SELECT 1 FROM users WHERE id = @id FOR KEY SHARE;", actor.UserId);
        await lockActor.ExecuteNonQueryAsync(ct);
        var result = await action(transaction, clock.GetUtcNow());
        await transaction.CommitAsync(ct);
        return result;
    }

    private static async Task Audit(NpgsqlTransaction transaction, SessionUser actor, string action, string targetType,
        Guid targetId, string summary, DateTimeOffset now, CancellationToken ct)
    {
        await using var command = Command(transaction, """
            INSERT INTO admin_audit_logs (id, actor_user_id, actor_email, action, target_type, target_id, summary, created_at)
            VALUES (@log, (SELECT id FROM users WHERE id = @id), @email, @action, @target_type, @target, @summary, @now);
            """, actor.UserId);
        command.Parameters.AddWithValue("log", Guid.NewGuid());
        command.Parameters.AddWithValue("email", actor.Email);
        command.Parameters.AddWithValue("action", action);
        command.Parameters.AddWithValue("target_type", targetType);
        command.Parameters.AddWithValue("target", targetId.ToString());
        command.Parameters.AddWithValue("summary", summary);
        command.Parameters.AddWithValue("now", now);
        await command.ExecuteNonQueryAsync(ct);
    }

    /// <summary>Runs a statement with <c>@id</c> and <c>@now</c> and returns its first value, if any.</summary>
    private static async Task<object?> Scalar(NpgsqlTransaction transaction, string sql, Guid id, DateTimeOffset now,
        CancellationToken ct)
    {
        await using var command = Command(transaction, sql, id);
        command.Parameters.AddWithValue("now", now);
        return await command.ExecuteScalarAsync(ct);
    }

    /// <summary>Reads the first row of a query with <c>@id</c>, or null when there is none.</summary>
    private static async Task<T?> Single<T>(NpgsqlTransaction transaction, string sql, Guid id,
        Func<NpgsqlDataReader, T> map, CancellationToken ct) where T : struct
    {
        await using var command = Command(transaction, sql, id);
        await using var reader = await command.ExecuteReaderAsync(ct);
        return await reader.ReadAsync(ct) ? map(reader) : null;
    }

    private static NpgsqlCommand Command(NpgsqlTransaction transaction, string sql, Guid id)
    {
        var command = new NpgsqlCommand(sql, transaction.Connection, transaction);
        command.Parameters.AddWithValue("id", id);
        return command;
    }
}
