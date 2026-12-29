using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.WebUtilities;
using Npgsql;

namespace FreshDays;

/// <summary>A dynamically registered OAuth client. Public clients have no secret hash.</summary>
internal sealed record OAuthClient(string ClientId, string ClientName, string[] RedirectUris, byte[]? SecretHash)
{
    /// <summary>Public clients must not send a secret; confidential clients must send the matching one.</summary>
    public bool Accepts(string? secret) => SecretHash is null
        ? secret is null
        : secret is not null && CryptographicOperations.FixedTimeEquals(OAuthServer.Hash(secret), SecretHash);
}

/// <summary>What one authorization allows: one client acting for one member of one household.</summary>
internal sealed record OAuthGrant(Guid GrantId, string ClientId, HouseholdActor Actor, string Scopes, string? Resource);

internal sealed record OAuthTokenPair(string AccessToken, string RefreshToken, string Scopes);

internal sealed record OAuthGrantSummary(Guid GrantId, string ClientId, string ClientName, string[] Scopes,
    DateTimeOffset CreatedAt, DateTimeOffset? LastUsedAt, DateTimeOffset ExpiresAt);

/// <summary>
/// An OAuth error response. The description is sent to the client, so it must never contain a code, token or secret.
/// </summary>
internal sealed class OAuthException(string error, string description, int status = StatusCodes.Status400BadRequest,
    string? redirectTo = null) : Exception(description)
{
    public string Error { get; } = error;
    public int Status { get; } = status;

    /// <summary>Where the consent page may send the user back with the error, when the client and redirect URI are valid.</summary>
    public string? RedirectTo { get; } = redirectTo;
}

/// <summary>
/// Storage and grant logic of the embedded OAuth 2.0 authorization server. Only SHA-256 hashes of authorization codes,
/// tokens and client secrets are stored; plaintext values exist solely in the response that issues them.
/// </summary>
internal sealed class OAuthServer(NpgsqlDataSource source, TimeProvider clock)
{
    public const string McpScope = "mcp";
    public const string AccessTokenPrefix = "fd_oat_";
    public const string RefreshTokenPrefix = "fd_ort_";
    public const string CodePrefix = "fd_oac_";
    public const string SecretPrefix = "fd_ocs_";
    public const int MaxRegistrationsPerHour = 200;
    public static readonly TimeSpan CodeLifetime = TimeSpan.FromMinutes(5);
    public static readonly TimeSpan AccessTokenLifetime = TimeSpan.FromHours(1);
    public static readonly TimeSpan RefreshTokenLifetime = TimeSpan.FromDays(30);

    // OAuth scopes and the MCP execution scopes they grant.
    private static readonly Dictionary<string, string> ExecutionScopes = new() { [McpScope] = McpExecutionContext.HouseholdScope };

    /// <summary>Seed for the per-grant advisory lock; distinct from the registration lock's seed.</summary>
    internal const long GrantLockSeed = 4_901;

    /// <summary>A refresh token that can still be exchanged.</summary>
    private const string ActiveRefresh = "revoked_at IS NULL AND rotated_at IS NULL AND expires_at > @now";

    /// <summary>Registers a client, or returns null when the hourly registration cap is reached.</summary>
    public async Task<(OAuthClient Client, DateTimeOffset IssuedAt, string? Secret)?> Register(string name,
        string[] redirectUris, bool confidential, CancellationToken cancellationToken)
    {
        var now = clock.GetUtcNow();
        await using var connection = await source.OpenConnectionAsync(cancellationToken);
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
        // Serialize registrations so the cap cannot be raced.
        await using var serialize = new NpgsqlCommand("SELECT pg_advisory_xact_lock(hashtextextended('oauth_clients', 49));",
            connection, transaction);
        await serialize.ExecuteNonQueryAsync(cancellationToken);
        await using var count = new NpgsqlCommand("SELECT count(*) FROM oauth_clients WHERE created_at > @since;",
            connection, transaction);
        count.Parameters.AddWithValue("since", now - TimeSpan.FromHours(1));
        if ((long)(await count.ExecuteScalarAsync(cancellationToken))! >= MaxRegistrationsPerHour)
            return null;

        var secret = confidential ? SecretPrefix + Random() : null;
        var client = new OAuthClient(WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(16)), name, redirectUris,
            secret is null ? null : Hash(secret));
        await using var insert = new NpgsqlCommand("""
            INSERT INTO oauth_clients
                (client_id, client_name, redirect_uris, token_endpoint_auth_method, client_secret_hash, created_at)
            VALUES (@id, @name, @uris, @method, @secret, @now);
            """, connection, transaction);
        insert.Parameters.AddWithValue("id", client.ClientId);
        insert.Parameters.AddWithValue("name", name);
        insert.Parameters.AddWithValue("uris", redirectUris);
        insert.Parameters.AddWithValue("method", confidential ? "client_secret_post" : "none");
        insert.Parameters.Add(new NpgsqlParameter<byte[]?>("secret", client.SecretHash));
        insert.Parameters.AddWithValue("now", now);
        await insert.ExecuteNonQueryAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return (client, now, secret);
    }

    public async Task<OAuthClient?> FindClient(string? clientId, CancellationToken cancellationToken)
    {
        await using var command = source.CreateCommand("""
            SELECT client_id, client_name, redirect_uris, client_secret_hash FROM oauth_clients WHERE client_id = @id;
            """);
        command.Parameters.Add(new NpgsqlParameter<string?>("id", clientId));
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        return await reader.ReadAsync(cancellationToken)
            ? new OAuthClient(reader.GetString(0), reader.GetString(1), reader.GetFieldValue<string[]>(2), reader[3] as byte[])
            : null;
    }

    /// <summary>
    /// Issues a single-use authorization code. The caller holds the membership lock. The code starts a new grant whose
    /// id nobody else knows until this transaction commits, so it needs no grant lock. The client row is locked first
    /// so that <see cref="CredentialCleanup"/> cannot delete the client (and with it, by cascade, this code) before the
    /// code commits; a client it deleted meanwhile is reported as unknown.
    /// </summary>
    public static async Task<string> CreateCode(NpgsqlTransaction transaction, OAuthGrant grant, string redirectUri,
        string codeChallenge, DateTimeOffset now, CancellationToken cancellationToken)
    {
        await using var client = Command(transaction, "SELECT 1 FROM oauth_clients WHERE client_id = @client FOR KEY SHARE;",
            null, null);
        client.Parameters.AddWithValue("client", grant.ClientId);
        if (await client.ExecuteScalarAsync(cancellationToken) is null)
            throw new OAuthException("invalid_client", "Unknown client_id.");

        var code = CodePrefix + Random();
        await using var insert = Command(transaction, """
            INSERT INTO oauth_authorization_codes (code_hash, grant_id, client_id, household_id, user_id, redirect_uri,
                code_challenge, code_challenge_method, scopes, resource, created_at, expires_at)
            VALUES (@hash, @grant, @client, @household, @user, @redirect, @challenge, 'S256', @scopes, @resource,
                @now, @expires);
            """, Hash(code), now);
        AddGrant(insert, grant);
        insert.Parameters.AddWithValue("redirect", redirectUri);
        insert.Parameters.AddWithValue("challenge", codeChallenge);
        insert.Parameters.AddWithValue("expires", now + CodeLifetime);
        await insert.ExecuteNonQueryAsync(cancellationToken);
        return code;
    }

    /// <summary>
    /// Redeems an authorization code exactly once. Any redemption attempt consumes the code, so a failed PKCE,
    /// client or redirect check cannot be retried; presenting a used code again revokes everything issued from it.
    /// A live code bound to another MCP resource than <paramref name="resource"/> is refused before it is consumed.
    /// </summary>
    public Task<OAuthTokenPair> ExchangeCode(OAuthClient client, string code, string verifier, string redirectUri,
        string resource, CancellationToken cancellationToken) => InTransaction((transaction, now) =>
        ExchangeCode(transaction, now, client, code, verifier, redirectUri, resource, cancellationToken), cancellationToken);

    /// <summary>
    /// Rotates a refresh token. Presenting a token that was already rotated or revoked means it leaked, so the whole
    /// grant family is revoked, whatever resource the request reaches. Concurrent refreshes with one token are
    /// serialized by the row lock: one succeeds. A token bound to another MCP resource is refused without rotating.
    /// </summary>
    public Task<OAuthTokenPair> Refresh(OAuthClient client, string refreshToken, string resource,
        CancellationToken cancellationToken) =>
        InTransaction((transaction, now) => Refresh(transaction, now, client, refreshToken, resource, cancellationToken),
            cancellationToken);

    private static async Task<OAuthTokenPair> ExchangeCode(NpgsqlTransaction transaction, DateTimeOffset now,
        OAuthClient client, string code, string verifier, string redirectUri, string resource,
        CancellationToken cancellationToken)
    {
        var hash = Hash(code);
        await LockMembership(transaction, "oauth_authorization_codes", "code_hash", hash, cancellationToken);
        await LockGrantOf(transaction, "oauth_authorization_codes", "code_hash", hash, cancellationToken);
        // Only a code that could still be redeemed is refused here; a used code falls through to replay detection.
        await using var target = Command(transaction, """
            SELECT EXISTS (
                SELECT 1 FROM oauth_authorization_codes
                WHERE code_hash = @hash AND used_at IS NULL AND expires_at > @now
                    AND resource IS NOT NULL AND resource <> @resource
            );
            """, hash, now);
        target.Parameters.AddWithValue("resource", resource);
        if ((bool)(await target.ExecuteScalarAsync(cancellationToken))!)
            throw InvalidTarget();
        await using var consume = Command(transaction, """
            UPDATE oauth_authorization_codes SET used_at = @now
            WHERE code_hash = @hash AND used_at IS NULL AND expires_at > @now
            RETURNING grant_id, client_id, household_id, user_id, scopes, resource, redirect_uri, code_challenge;
            """, hash, now);
        OAuthGrant? grant = null;
        string? boundRedirect = null, challenge = null;
        await using (var reader = await consume.ExecuteReaderAsync(cancellationToken))
            if (await reader.ReadAsync(cancellationToken))
            {
                grant = ReadGrant(reader);
                boundRedirect = reader.GetString(6);
                challenge = reader.GetString(7);
            }

        if (grant is null)
        {
            // A used code presented again has leaked: revoke every token issued from it.
            await RevokeFamilies(transaction, """
                SELECT grant_id FROM oauth_authorization_codes WHERE code_hash = @hash AND used_at IS NOT NULL
                """, now, cancellationToken, ("hash", hash));
            throw InvalidGrant("The authorization code is invalid, expired or already used.");
        }

        var pkce = Encoding.ASCII.GetBytes(WebEncoders.Base64UrlEncode(SHA256.HashData(Encoding.ASCII.GetBytes(verifier))));
        if (grant.ClientId != client.ClientId || boundRedirect != redirectUri ||
            !CryptographicOperations.FixedTimeEquals(pkce, Encoding.ASCII.GetBytes(challenge!)))
            throw InvalidGrant("The authorization code does not match this client, redirect_uri or code_verifier.");

        return await Issue(transaction, grant, now, cancellationToken);
    }

    private static async Task<OAuthTokenPair> Refresh(NpgsqlTransaction transaction, DateTimeOffset now,
        OAuthClient client, string refreshToken, string resource, CancellationToken cancellationToken)
    {
        var hash = Hash(refreshToken);
        await LockMembership(transaction, "oauth_refresh_tokens", "token_hash", hash, cancellationToken);
        await LockGrantOf(transaction, "oauth_refresh_tokens", "token_hash", hash, cancellationToken);
        await using var find = Command(transaction, """
            SELECT grant_id, client_id, household_id, user_id, scopes, resource,
                revoked_at IS NULL AND rotated_at IS NULL, expires_at > @now
            FROM oauth_refresh_tokens WHERE token_hash = @hash FOR UPDATE;
            """, hash, now);
        OAuthGrant? grant = null;
        bool active = false, live = false;
        await using (var reader = await find.ExecuteReaderAsync(cancellationToken))
            if (await reader.ReadAsync(cancellationToken))
            {
                grant = ReadGrant(reader);
                active = reader.GetBoolean(6);
                live = reader.GetBoolean(7);
            }

        if (grant is null)
            throw InvalidGrant("The refresh token is invalid.");
        if (!active)
        {
            await RevokeFamilies(transaction, "SELECT @grant", now, cancellationToken, ("grant", grant.GrantId));
            throw InvalidGrant("The refresh token was already used or revoked; the authorization has been revoked.");
        }
        if (!live || grant.ClientId != client.ClientId)
            throw InvalidGrant("The refresh token is expired or was issued to another client.");
        if (!BoundTo(grant.Resource, resource))
            throw InvalidTarget();

        await using var rotate = Command(transaction, """
            UPDATE oauth_refresh_tokens SET rotated_at = @now, last_used_at = @now WHERE token_hash = @hash;
            """, hash, now);
        await rotate.ExecuteNonQueryAsync(cancellationToken);
        return await Issue(transaction, grant, now, cancellationToken);
    }

    /// <summary>
    /// Revokes the grant family of an access or refresh token for an already authenticated caller (null when the
    /// request named no client) and returns whether it did. Following RFC 7009 §2.1, a token is only revoked for the
    /// client it was issued to: a confidential client's token needs that client authenticated, and a public client's
    /// token needs either that client_id or no client_id at all. Unknown tokens and tokens of other clients are
    /// ignored, so the endpoint still answers 200 without revealing them.
    /// </summary>
    public Task<bool> Revoke(string token, string? callerClientId, CancellationToken cancellationToken) =>
        InTransaction(async (transaction, now) =>
        {
            var credential = await FindCredential(transaction, Hash(token), cancellationToken);
            if (credential is null || (callerClientId is null ? credential.Confidential : callerClientId != credential.ClientId))
                return false;

            await LockMembership(transaction, credential.Actor, cancellationToken);
            await LockGrant(transaction, credential.GrantId, cancellationToken);
            await RevokeFamilies(transaction, "SELECT @grant", now, cancellationToken, ("grant", credential.GrantId));
            return true;
        }, cancellationToken);

    /// <summary>The grant, membership and client of an access or refresh token, or null for an unknown token.</summary>
    private static async Task<RevocableCredential?> FindCredential(NpgsqlTransaction transaction, byte[] hash,
        CancellationToken cancellationToken)
    {
        await using var command = Command(transaction, """
            SELECT credential.grant_id, credential.household_id, credential.user_id, credential.client_id,
                client.client_secret_hash IS NOT NULL
            FROM (SELECT grant_id, household_id, user_id, client_id FROM oauth_access_tokens WHERE token_hash = @hash
                UNION ALL
                SELECT grant_id, household_id, user_id, client_id FROM oauth_refresh_tokens WHERE token_hash = @hash
            ) AS credential
            JOIN oauth_clients AS client ON client.client_id = credential.client_id;
            """, hash, null);
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        return await reader.ReadAsync(cancellationToken)
            ? new RevocableCredential(reader.GetGuid(0), new HouseholdActor(reader.GetGuid(1), reader.GetGuid(2)),
                reader.GetString(3), reader.GetBoolean(4))
            : null;
    }

    private sealed record RevocableCredential(Guid GrantId, HouseholdActor Actor, string ClientId, bool Confidential);

    /// <summary>
    /// Accepts unexpired, unrevoked access tokens for this MCP resource (or stored without one) whose user is still a
    /// member of the bound household.
    /// </summary>
    public async Task<McpExecutionContext?> Resolve(string token, string resource, CancellationToken cancellationToken)
    {
        await using var command = source.CreateCommand("""
            UPDATE oauth_access_tokens AS token SET last_used_at = @now
            WHERE token.token_hash = @hash AND token.revoked_at IS NULL AND token.expires_at > @now
                AND (token.resource IS NULL OR token.resource = @resource) AND EXISTS (
                SELECT 1 FROM household_members AS member
                WHERE member.household_id = token.household_id AND member.user_id = token.user_id
            )
            RETURNING token.user_id, token.household_id, token.scopes;
            """);
        command.Parameters.AddWithValue("hash", Hash(token));
        command.Parameters.AddWithValue("now", clock.GetUtcNow());
        command.Parameters.AddWithValue("resource", resource);
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        return await reader.ReadAsync(cancellationToken)
            ? new McpExecutionContext(reader.GetGuid(0), reader.GetGuid(1), reader.GetString(2).Split(' ')
                .Select(scope => ExecutionScopes.GetValueOrDefault(scope, scope)).ToHashSet())
            : null;
    }

    /// <summary>The caller's grants in one household that can still be refreshed, newest first.</summary>
    public static async Task<IReadOnlyList<OAuthGrantSummary>> ListGrants(NpgsqlTransaction transaction,
        HouseholdActor actor, DateTimeOffset now, CancellationToken cancellationToken)
    {
        await using var command = Command(transaction, """
            SELECT refresh.grant_id, refresh.client_id, client.client_name, refresh.scopes,
                COALESCE(code.created_at, (
                    SELECT min(history.created_at) FROM oauth_refresh_tokens AS history
                    WHERE history.grant_id = refresh.grant_id)) AS created_at,
                GREATEST(
                    (SELECT max(used.last_used_at) FROM oauth_access_tokens AS used WHERE used.grant_id = refresh.grant_id),
                    (SELECT max(used.last_used_at) FROM oauth_refresh_tokens AS used WHERE used.grant_id = refresh.grant_id)),
                max(refresh.expires_at)
            FROM oauth_refresh_tokens AS refresh
            JOIN oauth_clients AS client ON client.client_id = refresh.client_id
            LEFT JOIN oauth_authorization_codes AS code ON code.grant_id = refresh.grant_id
            WHERE refresh.household_id = @household AND refresh.user_id = @user AND refresh.revoked_at IS NULL
                AND refresh.rotated_at IS NULL AND refresh.expires_at > @now
            GROUP BY refresh.grant_id, refresh.client_id, client.client_name, refresh.scopes, code.created_at
            ORDER BY created_at DESC, refresh.grant_id;
            """, null, now);
        command.Parameters.AddWithValue("household", actor.HouseholdId);
        command.Parameters.AddWithValue("user", actor.UserId);
        var grants = new List<OAuthGrantSummary>();
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
            grants.Add(new(reader.GetGuid(0), reader.GetString(1), reader.GetString(2), reader.GetString(3).Split(' '),
                reader.GetFieldValue<DateTimeOffset>(4), reader.GetFieldValue<DateTimeOffset?>(5),
                reader.GetFieldValue<DateTimeOffset>(6)));
        return grants;
    }

    /// <summary>Revokes one of the caller's listed grants, or returns false when it is not listed.</summary>
    public static async Task<bool> RevokeGrant(NpgsqlTransaction transaction, HouseholdActor actor, Guid grantId,
        DateTimeOffset now, CancellationToken cancellationToken)
    {
        // HouseholdAccess already holds the membership lock; the grant lock comes second, as everywhere else.
        await LockGrant(transaction, grantId, cancellationToken);
        return await RevokeFamilies(transaction, $"""
            SELECT DISTINCT grant_id FROM oauth_refresh_tokens
            WHERE grant_id = @grant AND household_id = @household AND user_id = @user AND {ActiveRefresh}
            """, now, cancellationToken, ("grant", grantId), ("household", actor.HouseholdId), ("user", actor.UserId)) == 1;
    }

    /// <summary>
    /// Revokes every access and refresh token and unused code of a grant for a system administrator, in the usual
    /// membership-then-grant lock order, and returns how many it revoked (0 when nothing was still unrevoked).
    /// </summary>
    public static async Task<long> RevokeWholeGrant(NpgsqlTransaction transaction, HouseholdActor actor, Guid grantId,
        DateTimeOffset now, CancellationToken cancellationToken)
    {
        await LockMembership(transaction, actor, cancellationToken);
        await LockGrant(transaction, grantId, cancellationToken);
        await using var command = Command(transaction, """
            WITH access AS (
                UPDATE oauth_access_tokens SET revoked_at = @now WHERE grant_id = @grant AND revoked_at IS NULL RETURNING 1
            ), refresh AS (
                UPDATE oauth_refresh_tokens SET revoked_at = @now WHERE grant_id = @grant AND revoked_at IS NULL RETURNING 1
            ), code AS (
                UPDATE oauth_authorization_codes SET used_at = @now WHERE grant_id = @grant AND used_at IS NULL RETURNING 1
            )
            SELECT (SELECT count(*) FROM access) + (SELECT count(*) FROM refresh) + (SELECT count(*) FROM code);
            """, null, now);
        command.Parameters.AddWithValue("grant", grantId);
        return (long)(await command.ExecuteScalarAsync(cancellationToken))!;
    }

    private static OAuthException InvalidGrant(string description) => new("invalid_grant", description);

    private static OAuthException InvalidTarget() =>
        new("invalid_target", "The authorization was granted for another resource than this MCP endpoint.");

    /// <summary>Credentials stored before resources were recorded, or issued without one, carry a null resource.</summary>
    private static bool BoundTo(string? stored, string resource) => stored is null || stored == resource;

    public static byte[] Hash(string value) => SHA256.HashData(Encoding.UTF8.GetBytes(value));

    private static string Random() => WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(32));

    /// <summary>
    /// Runs one token request in a transaction. An OAuth error still commits what the request decided, such as a
    /// consumed code or a revoked family, before the error is returned.
    /// </summary>
    private async Task<T> InTransaction<T>(Func<NpgsqlTransaction, DateTimeOffset, Task<T>> work,
        CancellationToken cancellationToken)
    {
        await using var connection = await source.OpenConnectionAsync(cancellationToken);
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
        try
        {
            var result = await work(transaction, clock.GetUtcNow());
            await transaction.CommitAsync(cancellationToken);
            return result;
        }
        catch (OAuthException)
        {
            await transaction.CommitAsync(cancellationToken);
            throw;
        }
    }

    /// <summary>
    /// Locks the membership a credential belongs to before the credential itself, the same order membership removal
    /// uses before its cascade reaches the credential, so a concurrent removal waits instead of deadlocking.
    /// The foreign key guarantees that an existing credential still has its membership.
    /// </summary>
    private static async Task LockMembership(NpgsqlTransaction transaction, string table, string column, byte[] hash,
        CancellationToken cancellationToken)
    {
        await using var command = Command(transaction, $"""
            SELECT 1 FROM household_members AS member
            JOIN {table} AS credential
                ON credential.household_id = member.household_id AND credential.user_id = member.user_id
            WHERE credential.{column} = @hash
            FOR KEY SHARE OF member;
            """, hash, null);
        await command.ExecuteNonQueryAsync(cancellationToken);
    }

    /// <summary>
    /// Serializes everything that issues tokens for a grant or revokes it, so a revocation never misses a token pair
    /// issued concurrently. Under READ COMMITTED a revoking UPDATE that waits on a row lock keeps the snapshot it took
    /// before the wait, so it would revoke a rotated refresh token yet miss the pair inserted by the same rotation.
    /// Taking this transaction-scoped lock in its own statement first makes every later statement see what the
    /// previous holder committed.
    /// <para>
    /// Lock order, the same in every transaction: household (FOR KEY SHARE, consent and grant management only), then
    /// membership (FOR KEY SHARE or FOR SHARE), then this grant lock, then the client row (FOR KEY SHARE, when a code
    /// or token is inserted), then the code and token rows. Membership removal takes the membership row before its
    /// cascade reaches the credentials and never takes a grant lock, so it cannot close a cycle with these
    /// transactions. <see cref="CredentialCleanup"/> only ever tries membership rows (<c>FOR KEY SHARE SKIP LOCKED</c>),
    /// then grant locks (<c>pg_try_advisory_xact_lock</c>), and client rows (<c>SKIP LOCKED</c>), and deletes only
    /// families, personal tokens and clients nobody else can still write to, so it never waits on a lock while holding
    /// one that these transactions or a membership deletion need.
    /// </para>
    /// </summary>
    private static async Task LockGrant(NpgsqlTransaction transaction, Guid grantId, CancellationToken cancellationToken)
    {
        await using var command = Command(transaction, "SELECT pg_advisory_xact_lock(hashtextextended(@grant::text, @seed));",
            null, null);
        command.Parameters.AddWithValue("grant", grantId);
        command.Parameters.AddWithValue("seed", GrantLockSeed);
        await command.ExecuteNonQueryAsync(cancellationToken);
    }

    /// <summary>Takes the grant lock of the credential with this hash; a grant id never changes, so no row lock is needed.</summary>
    private static async Task LockGrantOf(NpgsqlTransaction transaction, string table, string column, byte[] hash,
        CancellationToken cancellationToken)
    {
        await using var find = Command(transaction, $"SELECT grant_id FROM {table} WHERE {column} = @hash;", hash, null);
        if (await find.ExecuteScalarAsync(cancellationToken) is Guid grantId)
            await LockGrant(transaction, grantId, cancellationToken);
    }

    /// <summary>Locks a membership by its key, in the same mode and order as <see cref="LockMembership(NpgsqlTransaction, string, string, byte[], CancellationToken)"/>.</summary>
    private static async Task LockMembership(NpgsqlTransaction transaction, HouseholdActor actor,
        CancellationToken cancellationToken)
    {
        await using var command = Command(transaction, """
            SELECT 1 FROM household_members WHERE household_id = @household AND user_id = @user FOR KEY SHARE;
            """, null, null);
        command.Parameters.AddWithValue("household", actor.HouseholdId);
        command.Parameters.AddWithValue("user", actor.UserId);
        await command.ExecuteNonQueryAsync(cancellationToken);
    }

    /// <summary>Issues a one-hour access token and a 30-day refresh token for the grant.</summary>
    private static async Task<OAuthTokenPair> Issue(NpgsqlTransaction transaction, OAuthGrant grant, DateTimeOffset now,
        CancellationToken cancellationToken)
    {
        var access = AccessTokenPrefix + Random();
        var refresh = RefreshTokenPrefix + Random();
        await using var insert = Command(transaction, """
            INSERT INTO oauth_access_tokens
                (token_hash, grant_id, client_id, household_id, user_id, scopes, resource, created_at, expires_at)
            VALUES (@access, @grant, @client, @household, @user, @scopes, @resource, @now, @access_expires);
            INSERT INTO oauth_refresh_tokens
                (token_hash, grant_id, client_id, household_id, user_id, scopes, resource, created_at, expires_at)
            VALUES (@refresh, @grant, @client, @household, @user, @scopes, @resource, @now, @refresh_expires);
            """, null, now);
        AddGrant(insert, grant);
        insert.Parameters.AddWithValue("access", Hash(access));
        insert.Parameters.AddWithValue("refresh", Hash(refresh));
        insert.Parameters.AddWithValue("access_expires", now + AccessTokenLifetime);
        insert.Parameters.AddWithValue("refresh_expires", now + RefreshTokenLifetime);
        await insert.ExecuteNonQueryAsync(cancellationToken);
        return new OAuthTokenPair(access, refresh, grant.Scopes);
    }

    /// <summary>
    /// Revokes every access token, refresh token and unused code of the grants selected by <paramref name="grants"/>
    /// and returns how many grants were selected. The caller holds the lock of every grant that can be selected.
    /// </summary>
    private static async Task<long> RevokeFamilies(NpgsqlTransaction transaction, string grants, DateTimeOffset now,
        CancellationToken cancellationToken, params (string Name, object Value)[] parameters)
    {
        await using var command = Command(transaction, $"""
            WITH family (grant_id) AS ({grants}),
            access AS (
                UPDATE oauth_access_tokens SET revoked_at = @now
                WHERE grant_id IN (SELECT family.grant_id FROM family) AND revoked_at IS NULL
            ),
            refresh AS (
                UPDATE oauth_refresh_tokens SET revoked_at = @now
                WHERE grant_id IN (SELECT family.grant_id FROM family) AND revoked_at IS NULL
            ),
            code AS (
                UPDATE oauth_authorization_codes SET used_at = @now
                WHERE grant_id IN (SELECT family.grant_id FROM family) AND used_at IS NULL
            )
            SELECT count(*) FROM family;
            """, null, now);
        foreach (var (name, value) in parameters)
            command.Parameters.AddWithValue(name, value);
        return (long)(await command.ExecuteScalarAsync(cancellationToken))!;
    }

    private static OAuthGrant ReadGrant(NpgsqlDataReader reader) => new(reader.GetGuid(0), reader.GetString(1),
        new HouseholdActor(reader.GetGuid(2), reader.GetGuid(3)), reader.GetString(4), reader[5] as string);

    private static void AddGrant(NpgsqlCommand command, OAuthGrant grant)
    {
        command.Parameters.AddWithValue("grant", grant.GrantId);
        command.Parameters.AddWithValue("client", grant.ClientId);
        command.Parameters.AddWithValue("household", grant.Actor.HouseholdId);
        command.Parameters.AddWithValue("user", grant.Actor.UserId);
        command.Parameters.AddWithValue("scopes", grant.Scopes);
        command.Parameters.Add(new NpgsqlParameter<string?>("resource", grant.Resource));
    }

    private static NpgsqlCommand Command(NpgsqlTransaction transaction, string sql, byte[]? hash, DateTimeOffset? now)
    {
        var command = new NpgsqlCommand(sql, transaction.Connection, transaction);
        if (hash is not null)
            command.Parameters.AddWithValue("hash", hash);
        if (now is not null)
            command.Parameters.AddWithValue("now", now.Value);
        return command;
    }
}
