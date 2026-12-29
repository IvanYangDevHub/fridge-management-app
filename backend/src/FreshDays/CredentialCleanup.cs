using Npgsql;

namespace FreshDays;

/// <summary>
/// Sizes and timing of <see cref="CredentialCleanup"/>, chosen for a 1 vCPU / 1 GB host: short transactions of at most
/// <see cref="BatchSize"/> families or personal tokens, a pause between them, and at most <see cref="MaxPerRun"/> of each
/// of those kinds per run; whatever is left waits for the next run.
/// Clients have their own, smaller sizes: the codes and tokens referencing a client have no index on client_id, so
/// deleting each client makes PostgreSQL's ON DELETE CASCADE scan all three tables once more. With 200,000 access and
/// 200,000 refresh tokens that measured about 40 ms per client on one core, so <see cref="ClientBatchSize"/> keeps one
/// batch near a quarter of a second at that size.
/// </summary>
internal sealed record CredentialCleanupOptions
{
    public const string EnabledSetting = "CredentialCleanup:Enabled";

    /// <summary>How long a grant family, revoked personal token or idle client is kept after it ended.</summary>
    public static readonly TimeSpan Retention = TimeSpan.FromDays(30);

    public int BatchSize { get; init; } = 50;
    public int MaxPerRun { get; init; } = 1_000;
    public int ClientBatchSize { get; init; } = 5;
    public int ClientMaxPerRun { get; init; } = 200;
    public TimeSpan BatchPause { get; init; } = TimeSpan.FromSeconds(1);
    public TimeSpan StartupDelay { get; init; } = TimeSpan.FromMinutes(5);
    public TimeSpan Interval { get; init; } = TimeSpan.FromDays(1);
}

/// <summary>Rows one cleanup run deleted, by kind. <see cref="LimitReached"/> means more may be left for the next run.</summary>
internal sealed record CredentialCleanupResult(long GrantFamilies, long Codes, long AccessTokens, long RefreshTokens,
    long PersonalTokens, long Clients, int Batches, bool LimitReached);

/// <summary>
/// Deletes OAuth and personal MCP credentials that ended more than <see cref="CredentialCleanupOptions.Retention"/> ago.
/// <list type="bullet">
/// <item>An OAuth grant family (its code and every access and refresh token sharing the grant_id) goes as a whole, once
/// nothing in it is usable and its latest end (expiry or revocation, whichever came first) is past the retention. A
/// family that is still usable keeps every row, so replay detection, its creation time and last use stay intact.</item>
/// <item>A personal MCP token goes once it has been revoked for the retention period; unrevoked tokens stay.</item>
/// <item>An OAuth client goes once it was registered before the retention period and no code or token refers to it.</item>
/// </list>
/// Nothing else is touched, admin audit logs included.
/// <para>
/// Each batch first locks the memberships its rows belong to (<c>FOR KEY SHARE SKIP LOCKED</c>, the mode token requests
/// use) and only deletes rows of memberships it locked. Removing a member, leaving, deleting a household or deleting an
/// account deletes the membership first and only then cascades into these rows, one membership after another, while a
/// batch deletes table by table across memberships; without the membership lock the two could each hold rows the
/// other needs next. A membership being deleted right now is skipped (the cascade removes its rows anyway), and one
/// deleted later waits for the batch to commit.
/// </para>
/// </summary>
internal sealed class CredentialCleanup(NpgsqlDataSource source, TimeProvider clock, CredentialCleanupOptions options)
{
    /// <summary>
    /// One row per code or token (optionally filtered) with its grant, when it ended and whether it can still be used.
    /// A code has no revocation time and lives five minutes, so its expiry is its end.
    /// </summary>
    private static string FamilyRows(string filter = "") => $"""
        SELECT grant_id, expires_at AS ended, used_at IS NULL AND expires_at > @now AS usable
        FROM oauth_authorization_codes {filter}
        UNION ALL
        SELECT grant_id, LEAST(expires_at, revoked_at), revoked_at IS NULL AND expires_at > @now
        FROM oauth_access_tokens {filter}
        UNION ALL
        SELECT grant_id, LEAST(expires_at, revoked_at), revoked_at IS NULL AND rotated_at IS NULL AND expires_at > @now
        FROM oauth_refresh_tokens {filter}
        """;

    /// <summary>Nothing in the family is usable and its latest end is past the retention.</summary>
    private const string EndedFamily = "NOT bool_or(credential.usable) AND max(credential.ended) <= @cutoff";

    private const string Unreferenced = """
        NOT EXISTS (SELECT 1 FROM oauth_authorization_codes AS code WHERE code.client_id = client.client_id)
        AND NOT EXISTS (SELECT 1 FROM oauth_access_tokens AS access WHERE access.client_id = client.client_id)
        AND NOT EXISTS (SELECT 1 FROM oauth_refresh_tokens AS refresh WHERE refresh.client_id = client.client_id)
        """;

    public async Task<CredentialCleanupResult> Run(CancellationToken cancellationToken)
    {
        var now = clock.GetUtcNow();
        var cutoff = now - CredentialCleanupOptions.Retention;
        var batches = 0;
        var limitReached = false;

        // Candidates are found once per kind with a single scan (the end-time columns are not indexed), then deleted
        // in batches that re-check every condition under their own locks.
        var families = await Candidates<Guid>($"""
            SELECT credential.grant_id FROM ({FamilyRows()}) AS credential
            GROUP BY credential.grant_id HAVING {EndedFamily}
            ORDER BY max(credential.ended), credential.grant_id LIMIT @limit;
            """, options.MaxPerRun, now, cutoff, cancellationToken);
        long grantFamilies = 0, codes = 0, accessTokens = 0, refreshTokens = 0;
        foreach (var batch in families.Ids.Chunk(options.BatchSize))
        {
            await PauseBefore(batches++, cancellationToken);
            var (deleted, code, access, refresh) = await DeleteFamilies(batch, now, cutoff, cancellationToken);
            (grantFamilies, codes, accessTokens, refreshTokens) =
                (grantFamilies + deleted, codes + code, accessTokens + access, refreshTokens + refresh);
        }
        limitReached |= families.Full;

        var personal = await Candidates<Guid>("""
            SELECT id FROM mcp_api_tokens WHERE revoked_at <= @cutoff ORDER BY revoked_at, id LIMIT @limit;
            """, options.MaxPerRun, now, cutoff, cancellationToken);
        long personalTokens = 0;
        foreach (var batch in personal.Ids.Chunk(options.BatchSize))
        {
            await PauseBefore(batches++, cancellationToken);
            personalTokens += await DeletePersonalTokens(batch, cutoff, cancellationToken);
        }
        limitReached |= personal.Full;

        var idle = await Candidates<string>($"""
            SELECT client_id FROM oauth_clients AS client WHERE created_at <= @cutoff AND {Unreferenced}
            ORDER BY created_at, client_id LIMIT @limit;
            """, options.ClientMaxPerRun, now, cutoff, cancellationToken);
        long clients = 0;
        foreach (var batch in idle.Ids.Chunk(options.ClientBatchSize))
        {
            await PauseBefore(batches++, cancellationToken);
            clients += await DeleteClients(batch, cutoff, cancellationToken);
        }
        limitReached |= idle.Full;

        return new CredentialCleanupResult(grantFamilies, codes, accessTokens, refreshTokens, personalTokens, clients,
            batches, limitReached);
    }

    /// <summary>
    /// Deletes the families of one batch in one transaction. Their memberships are locked first and then each family's
    /// grant lock is tried, the same membership-then-grant order every issuance and revocation follows; a family whose
    /// membership is being deleted or whose grant is in use right now is skipped until the next run instead of waited
    /// for. The locks are taken in their own statements so that the re-check sees whatever their previous holders
    /// committed; the re-check and the deletes share one statement and thus one snapshot, so a family goes whole or not
    /// at all. Every row it deletes then belongs to a locked membership and a held grant, so no other transaction can be
    /// writing to it, whatever order the deletes run in.
    /// </summary>
    private async Task<(long Families, long Codes, long Access, long Refresh)> DeleteFamilies(Guid[] grants,
        DateTimeOffset now, DateTimeOffset cutoff, CancellationToken cancellationToken)
    {
        await using var connection = await source.OpenConnectionAsync(cancellationToken);
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
        var members = await OfLockedMemberships(transaction, """
            SELECT grant_id, household_id, user_id FROM oauth_authorization_codes WHERE grant_id = ANY(@ids)
            UNION SELECT grant_id, household_id, user_id FROM oauth_access_tokens WHERE grant_id = ANY(@ids)
            UNION SELECT grant_id, household_id, user_id FROM oauth_refresh_tokens WHERE grant_id = ANY(@ids)
            """, grants, cancellationToken);
        await using var lockGrants = new NpgsqlCommand("""
            SELECT array_agg(candidate.grant_id) FROM unnest(@ids) AS candidate(grant_id)
            WHERE pg_try_advisory_xact_lock(hashtextextended(candidate.grant_id::text, @seed));
            """, connection, transaction);
        lockGrants.Parameters.AddWithValue("ids", members);
        lockGrants.Parameters.AddWithValue("seed", OAuthServer.GrantLockSeed);
        var locked = await lockGrants.ExecuteScalarAsync(cancellationToken) as Guid[] ?? [];

        await using var delete = new NpgsqlCommand($"""
            WITH family AS (
                SELECT credential.grant_id FROM ({FamilyRows("WHERE grant_id = ANY(@ids)")}) AS credential
                GROUP BY credential.grant_id HAVING {EndedFamily}
            ),
            code AS (
                DELETE FROM oauth_authorization_codes WHERE grant_id IN (SELECT grant_id FROM family) RETURNING 1
            ),
            access AS (
                DELETE FROM oauth_access_tokens WHERE grant_id IN (SELECT grant_id FROM family) RETURNING 1
            ),
            refresh AS (
                DELETE FROM oauth_refresh_tokens WHERE grant_id IN (SELECT grant_id FROM family) RETURNING 1
            )
            SELECT (SELECT count(*) FROM family), (SELECT count(*) FROM code), (SELECT count(*) FROM access),
                (SELECT count(*) FROM refresh);
            """, connection, transaction);
        delete.Parameters.AddWithValue("ids", locked);
        delete.Parameters.AddWithValue("now", now);
        delete.Parameters.AddWithValue("cutoff", cutoff);
        (long, long, long, long) counts;
        await using (var reader = await delete.ExecuteReaderAsync(cancellationToken))
        {
            await reader.ReadAsync(cancellationToken);
            counts = (reader.GetInt64(0), reader.GetInt64(1), reader.GetInt64(2), reader.GetInt64(3));
        }
        await transaction.CommitAsync(cancellationToken);
        return counts;
    }

    /// <summary>
    /// Deletes idle clients of one batch in one transaction. Codes and tokens cascade from their client, so a client
    /// must never be deleted while an authorization is being issued for it: issuance holds <c>FOR KEY SHARE</c> on the
    /// client row from before it inserts until it commits, so clients locked that way are skipped, and once this
    /// transaction holds <c>FOR UPDATE</c> new issuance waits and then finds the client gone. The re-check runs in a
    /// later statement, so it sees every code or token committed before the lock was taken.
    /// </summary>
    private async Task<long> DeleteClients(string[] clientIds, DateTimeOffset cutoff, CancellationToken cancellationToken)
    {
        await using var connection = await source.OpenConnectionAsync(cancellationToken);
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
        await using var lockClients = new NpgsqlCommand("""
            SELECT array_agg(client_id) FROM (
                SELECT client_id FROM oauth_clients WHERE client_id = ANY(@ids) FOR UPDATE SKIP LOCKED
            ) AS locked;
            """, connection, transaction);
        lockClients.Parameters.AddWithValue("ids", clientIds);
        var locked = await lockClients.ExecuteScalarAsync(cancellationToken) as string[] ?? [];

        await using var delete = new NpgsqlCommand($"""
            DELETE FROM oauth_clients AS client
            WHERE client.client_id = ANY(@ids) AND client.created_at <= @cutoff AND {Unreferenced};
            """, connection, transaction);
        delete.Parameters.AddWithValue("ids", locked);
        delete.Parameters.AddWithValue("cutoff", cutoff);
        var deleted = await delete.ExecuteNonQueryAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return deleted;
    }

    /// <summary>Up to <paramref name="limit"/> ids, and whether the limit cut the list short.</summary>
    private async Task<(T[] Ids, bool Full)> Candidates<T>(string sql, int limit, DateTimeOffset now, DateTimeOffset cutoff,
        CancellationToken cancellationToken)
    {
        await using var command = source.CreateCommand(sql);
        command.Parameters.AddWithValue("now", now);
        command.Parameters.AddWithValue("cutoff", cutoff);
        command.Parameters.AddWithValue("limit", limit + 1);
        var ids = new List<T>();
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
            ids.Add(reader.GetFieldValue<T>(0));
        return ids.Count > limit ? (ids[..limit].ToArray(), true) : (ids.ToArray(), false);
    }

    /// <summary>
    /// Deletes the batch's personal tokens that are still revoked for the retention period, in one transaction that
    /// first locks their memberships the way <see cref="DeleteFamilies"/> does and skips tokens of memberships being
    /// deleted.
    /// </summary>
    private async Task<long> DeletePersonalTokens(Guid[] ids, DateTimeOffset cutoff, CancellationToken cancellationToken)
    {
        await using var connection = await source.OpenConnectionAsync(cancellationToken);
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
        var locked = await OfLockedMemberships(transaction,
            "SELECT id, household_id, user_id FROM mcp_api_tokens WHERE id = ANY(@ids)", ids, cancellationToken);
        await using var command = new NpgsqlCommand(
            "DELETE FROM mcp_api_tokens WHERE id = ANY(@ids) AND revoked_at <= @cutoff;", connection, transaction);
        command.Parameters.AddWithValue("ids", locked);
        command.Parameters.AddWithValue("cutoff", cutoff);
        var deleted = await command.ExecuteNonQueryAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return deleted;
    }

    /// <summary>
    /// Locks the memberships of the <paramref name="candidates"/> (id, household_id, user_id rows selected by
    /// <c>@ids</c>) with <c>FOR KEY SHARE SKIP LOCKED</c> and returns the ids whose membership it locked. Deleting a
    /// membership locks its row <c>FOR UPDATE</c> before cascading, so a membership being deleted (or otherwise changed
    /// under <c>FOR UPDATE</c>) is skipped until the next run, and one deleted later waits for this short transaction.
    /// Token requests and household access hold <c>FOR KEY SHARE</c> or <c>FOR SHARE</c>, which never make cleanup skip.
    /// </summary>
    private static async Task<Guid[]> OfLockedMemberships(NpgsqlTransaction transaction, string candidates, Guid[] ids,
        CancellationToken cancellationToken)
    {
        await using var command = new NpgsqlCommand($"""
            WITH candidate (id, household_id, user_id) AS ({candidates}),
            member AS MATERIALIZED (
                SELECT household_id, user_id FROM household_members
                WHERE (household_id, user_id) IN (SELECT household_id, user_id FROM candidate)
                FOR KEY SHARE SKIP LOCKED
            )
            SELECT array_agg(DISTINCT candidate.id) FROM candidate JOIN member USING (household_id, user_id);
            """, transaction.Connection, transaction);
        command.Parameters.AddWithValue("ids", ids);
        return await command.ExecuteScalarAsync(cancellationToken) as Guid[] ?? [];
    }

    /// <summary>Yields the CPU and database between batches: before every batch but the first of the run.</summary>
    private Task PauseBefore(int earlierBatches, CancellationToken cancellationToken) => earlierBatches == 0
        ? Task.CompletedTask
        : Task.Delay(options.BatchPause, clock, cancellationToken);
}

/// <summary>
/// Runs <see cref="CredentialCleanup"/> shortly after startup and then once a day. It is independent of
/// <see cref="ExpiryWorker"/> and of <c>DisableWorker</c>, so a test machine with LINE reminders off still cleans up. It
/// only runs in phase two and can be turned off with <c>CredentialCleanup:Enabled=false</c>. A failed run is logged and
/// the next one happens as scheduled; only counts are logged, never tokens, hashes or personal data.
/// </summary>
internal sealed class CredentialCleanupWorker(CredentialCleanup cleanup, CredentialCleanupOptions options,
    IConfiguration config, TimeProvider clock, ILogger<CredentialCleanupWorker> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!config.GetValue<bool>("Product:PhaseTwo"))
        {
            logger.LogInformation("Credential cleanup is off: Product:PhaseTwo is not enabled.");
            return;
        }
        if (!config.GetValue(CredentialCleanupOptions.EnabledSetting, true))
        {
            logger.LogInformation("Credential cleanup is disabled by {Setting}=false.", CredentialCleanupOptions.EnabledSetting);
            return;
        }

        logger.LogInformation("Credential cleanup scheduled: first run in {StartupDelay}, then every {Interval}.",
            options.StartupDelay, options.Interval);
        await Task.Delay(options.StartupDelay, clock, stoppingToken);
        while (true)
        {
            try
            {
                var result = await cleanup.Run(stoppingToken);
                logger.LogInformation(
                    "Credential cleanup deleted {GrantFamilies} OAuth grant families ({Codes} authorization codes, " +
                    "{AccessTokens} access tokens, {RefreshTokens} refresh tokens), {PersonalTokens} revoked personal " +
                    "MCP tokens and {Clients} idle OAuth clients in {Batches} batches; run limit reached: {LimitReached}.",
                    result.GrantFamilies, result.Codes, result.AccessTokens, result.RefreshTokens, result.PersonalTokens,
                    result.Clients, result.Batches, result.LimitReached);
            }
            catch (Exception error)
            {
                logger.LogError(error, "Credential cleanup failed; the next run is in {Interval}.", options.Interval);
            }
            await Task.Delay(options.Interval, clock, stoppingToken);
        }
    }
}
