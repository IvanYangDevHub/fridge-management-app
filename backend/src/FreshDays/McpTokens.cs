using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.WebUtilities;
using Npgsql;

namespace FreshDays;

internal sealed record McpTokenSummary(Guid Id, string Name, string TokenPrefix, DateTimeOffset CreatedAt,
    DateTimeOffset? LastUsedAt);

/// <summary>
/// Personal MCP API tokens. Each token is bound to one member of one household. Only the SHA-256 hash is stored;
/// the plaintext exists solely in the creation response.
/// </summary>
internal sealed class PersonalApiTokens(NpgsqlDataSource source, TimeProvider clock) : IMcpAccessTokenResolver
{
    public const string TokenPrefix = "fd_mcp_";
    public const int MaxActivePerMember = 10;
    public const int MaxNameLength = 50;
    private const int DisplayPrefixLength = 11;
    private const string Columns = "id, name, token_prefix, created_at, last_used_at";

    /// <summary>Accepts unrevoked tokens whose user is still a member of the bound household, and records the use.</summary>
    public async Task<McpExecutionContext?> Resolve(string token, CancellationToken cancellationToken)
    {
        await using var command = source.CreateCommand("""
            UPDATE mcp_api_tokens AS token SET last_used_at = @now
            WHERE token.token_hash = @hash AND token.revoked_at IS NULL AND EXISTS (
                SELECT 1 FROM household_members AS member
                WHERE member.household_id = token.household_id AND member.user_id = token.user_id
            )
            RETURNING token.user_id, token.household_id;
            """);
        command.Parameters.AddWithValue("hash", Hash(token));
        command.Parameters.AddWithValue("now", clock.GetUtcNow());
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        return await reader.ReadAsync(cancellationToken)
            ? new McpExecutionContext(reader.GetGuid(0), reader.GetGuid(1), new HashSet<string> { McpExecutionContext.HouseholdScope })
            : null;
    }

    public static async Task<IReadOnlyList<McpTokenSummary>> List(NpgsqlTransaction transaction, HouseholdActor actor,
        CancellationToken cancellationToken)
    {
        await using var command = Command(transaction, actor, $"""
            SELECT {Columns} FROM mcp_api_tokens
            WHERE household_id = @household AND user_id = @user AND revoked_at IS NULL
            ORDER BY created_at DESC, id;
            """);
        var tokens = new List<McpTokenSummary>();
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
            tokens.Add(Summary(reader));
        return tokens;
    }

    /// <summary>Creates a token, or returns null when the member already has the maximum number of active tokens.</summary>
    public static async Task<(McpTokenSummary Summary, string Token)?> Create(NpgsqlTransaction transaction,
        HouseholdActor actor, string name, DateTimeOffset now, CancellationToken cancellationToken)
    {
        // Serialize creations by the same member in the same household so the cap cannot be raced.
        await using var serialize = Command(transaction, actor, """
            SELECT pg_advisory_xact_lock(hashtextextended(@household::text || '/' || @user::text, 43));
            """);
        await serialize.ExecuteNonQueryAsync(cancellationToken);
        await using var count = Command(transaction, actor, """
            SELECT count(*) FROM mcp_api_tokens
            WHERE household_id = @household AND user_id = @user AND revoked_at IS NULL;
            """);
        if ((long)(await count.ExecuteScalarAsync(cancellationToken))! >= MaxActivePerMember)
            return null;

        var token = TokenPrefix + WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(32));
        await using var insert = Command(transaction, actor, $"""
            INSERT INTO mcp_api_tokens (id, token_hash, token_prefix, name, household_id, user_id, created_at)
            VALUES (@id, @hash, @prefix, @name, @household, @user, @now)
            RETURNING {Columns};
            """);
        insert.Parameters.AddWithValue("id", Guid.NewGuid());
        insert.Parameters.AddWithValue("hash", Hash(token));
        insert.Parameters.AddWithValue("prefix", token[..DisplayPrefixLength]);
        insert.Parameters.AddWithValue("name", name);
        insert.Parameters.AddWithValue("now", now);
        await using var reader = await insert.ExecuteReaderAsync(cancellationToken);
        await reader.ReadAsync(cancellationToken);
        return (Summary(reader), token);
    }

    public static async Task<bool> Revoke(NpgsqlTransaction transaction, HouseholdActor actor, Guid id,
        DateTimeOffset now, CancellationToken cancellationToken)
    {
        await using var command = Command(transaction, actor, """
            UPDATE mcp_api_tokens SET revoked_at = @now
            WHERE id = @id AND household_id = @household AND user_id = @user AND revoked_at IS NULL;
            """);
        command.Parameters.AddWithValue("id", id);
        command.Parameters.AddWithValue("now", now);
        return await command.ExecuteNonQueryAsync(cancellationToken) == 1;
    }

    private static byte[] Hash(string token) => SHA256.HashData(Encoding.UTF8.GetBytes(token));

    private static McpTokenSummary Summary(NpgsqlDataReader reader) => new(reader.GetGuid(0), reader.GetString(1),
        reader.GetString(2), reader.GetFieldValue<DateTimeOffset>(3), reader.GetFieldValue<DateTimeOffset?>(4));

    private static NpgsqlCommand Command(NpgsqlTransaction transaction, HouseholdActor actor, string sql)
    {
        var command = new NpgsqlCommand(sql, transaction.Connection, transaction);
        command.Parameters.AddWithValue("household", actor.HouseholdId);
        command.Parameters.AddWithValue("user", actor.UserId);
        return command;
    }
}

/// <summary>Session-authenticated management of the caller's own MCP tokens in one household.</summary>
internal static class McpTokenEndpoints
{
    public const string McpEndpoint = "/mcp";

    public static void MapMcpTokens(this RouteGroupBuilder households)
    {
        var routes = households.MapGroup("/{householdId:guid}/mcp-tokens");

        routes.MapGet("", (Guid householdId, HttpContext context, NpgsqlDataSource source) =>
            AsMember(householdId, context, source, async (transaction, actor, cancellationToken) =>
                Results.Ok(await PersonalApiTokens.List(transaction, actor, cancellationToken))));

        routes.MapPost("", [RequestSizeLimit(4_096)] (Guid householdId, TokenName request, HttpContext context,
            NpgsqlDataSource source, TimeProvider clock) =>
            AsMember(householdId, context, source, async (transaction, actor, cancellationToken) =>
            {
                var name = request.Name?.Trim();
                if (string.IsNullOrEmpty(name) || name.Length > PersonalApiTokens.MaxNameLength || name.Contains('\0'))
                    return Results.BadRequest(new { error = "invalid_name" });

                var created = await PersonalApiTokens.Create(transaction, actor, name, clock.GetUtcNow(), cancellationToken);
                if (created is null)
                    return Results.Conflict(new { error = "token_limit_reached" });

                var (summary, token) = created.Value;
                return Results.Json(new
                {
                    summary.Id, summary.Name, summary.TokenPrefix, summary.CreatedAt, summary.LastUsedAt,
                    token, mcpEndpoint = McpEndpoint,
                }, statusCode: StatusCodes.Status201Created);
            }));

        routes.MapDelete("/{tokenId:guid}", (Guid householdId, Guid tokenId, HttpContext context, NpgsqlDataSource source,
            TimeProvider clock) =>
            AsMember(householdId, context, source, async (transaction, actor, cancellationToken) =>
                await PersonalApiTokens.Revoke(transaction, actor, tokenId, clock.GetUtcNow(), cancellationToken)
                    ? Results.NoContent() : Results.NotFound()));
    }

    internal static Task<IResult> AsMember(Guid householdId, HttpContext context, NpgsqlDataSource source,
        Func<NpgsqlTransaction, HouseholdActor, CancellationToken, Task<IResult>> action)
    {
        var actor = new HouseholdActor(householdId, AppSessions.UserId(context.User));
        return HouseholdAccess.Run(source, actor, (transaction, cancellationToken) => action(transaction, actor, cancellationToken),
            () => Results.Forbid(), context.RequestAborted);
    }

    private sealed record TokenName(string? Name);
}
