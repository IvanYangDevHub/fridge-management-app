using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Npgsql;
using Xunit;

namespace FreshDays.Tests;

/// <summary>
/// Revocation (RFC 7009) client authentication, and revocation racing token issuance. The races are made deterministic
/// by holding a row lock on the client that the issuing transaction needs for its foreign key check, so it stops after
/// rotating or consuming but before inserting the new pair; the test then waits on <c>pg_blocking_pids</c> until the
/// revocation is queued behind it before letting the issuance commit.
/// </summary>
public class OAuthRevocationTests
{
    public enum Revocation { AccessToken, RotatingRefreshToken, ManagementDelete, RefreshReplay, CodeReplay }

    [Theory]
    [InlineData(Revocation.AccessToken)]
    [InlineData(Revocation.RotatingRefreshToken)]
    [InlineData(Revocation.ManagementDelete)]
    [InlineData(Revocation.RefreshReplay)]
    [InlineData(Revocation.CodeReplay)]
    public async Task RevocationWaitingOnAConcurrentRotationAlsoRevokesThePairItIssues(Revocation revocation)
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var clientId = await OAuthTestKit.RegisterClient(harness);
        var (verifier, challenge) = OAuthTestKit.Pkce();
        var code = await OAuthTestKit.Code(browser, clientId, household, challenge);
        var exchange = OAuthTestKit.CodeForm(clientId, code, verifier);
        using var exchangeClient = harness.Anonymous();
        var issued = await OAuthTestKit.TokenOk(exchangeClient, exchange);
        var original = new OAuthTokens(clientId, issued.GetProperty("access_token").GetString()!,
            issued.GetProperty("refresh_token").GetString()!);
        var rotating = revocation == Revocation.RefreshReplay ? await OAuthTestKit.Refresh(harness, original) : original;
        var grant = await GrantOf(harness, rotating.AccessToken);

        await using var holder = await IssuanceBlocker.Hold(harness, rotating.ClientId);
        using var refreshClient = harness.Anonymous();
        var refreshing = OAuthTestKit.Token(refreshClient, OAuthTestKit.RefreshForm(rotating.ClientId, rotating.RefreshToken));
        var refreshPid = await holder.WaitForBlocked(holder.Pid);

        using var revokeClient = harness.Anonymous();
        Task<HttpResponseMessage> revoking = revocation switch
        {
            Revocation.AccessToken => Revoke(revokeClient, ("token", rotating.AccessToken)),
            Revocation.RotatingRefreshToken => Revoke(revokeClient, ("token", rotating.RefreshToken),
                ("client_id", rotating.ClientId)),
            Revocation.ManagementDelete => browser.DeleteAsync($"{OAuthTestKit.Grants(household)}/{grant}"),
            Revocation.CodeReplay => OAuthTestKit.Token(revokeClient, exchange),
            _ => OAuthTestKit.Token(revokeClient, OAuthTestKit.RefreshForm(original.ClientId, original.RefreshToken)),
        };
        await holder.WaitForBlocked(refreshPid);
        await holder.Release();

        using var refreshed = await refreshing;
        Assert.Equal(HttpStatusCode.OK, refreshed.StatusCode);
        var pair = await refreshed.Content.ReadFromJsonAsync<JsonElement>();
        using var revoked = await revoking;
        Assert.Equal(revocation switch
        {
            Revocation.ManagementDelete => HttpStatusCode.NoContent,
            Revocation.RefreshReplay or Revocation.CodeReplay => HttpStatusCode.BadRequest,
            _ => HttpStatusCode.OK,
        }, revoked.StatusCode);

        Assert.Equal(0L, await harness.Scalar<long>("""
            SELECT (SELECT count(*) FROM oauth_access_tokens WHERE grant_id = @grant AND revoked_at IS NULL)
                + (SELECT count(*) FROM oauth_refresh_tokens WHERE grant_id = @grant AND revoked_at IS NULL)
            """, ("grant", grant)));
        foreach (var token in new[] { rotating.AccessToken, pair.GetProperty("access_token").GetString()! })
            Assert.Equal(HttpStatusCode.Unauthorized, await OAuthTestKit.McpStatus(harness, token));
        using var client = harness.Anonymous();
        Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            OAuthTestKit.RefreshForm(rotating.ClientId, pair.GetProperty("refresh_token").GetString()!)));
    }

    [Fact]
    public async Task ReplayingACodeWhileItIsBeingExchangedRevokesTheIssuedPair()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var clientId = await OAuthTestKit.RegisterClient(harness);
        var (verifier, challenge) = OAuthTestKit.Pkce();
        var code = await OAuthTestKit.Code(browser, clientId, household, challenge);

        await using var holder = await IssuanceBlocker.Hold(harness, clientId);
        using var exchangeClient = harness.Anonymous();
        var exchanging = OAuthTestKit.Token(exchangeClient, OAuthTestKit.CodeForm(clientId, code, verifier));
        var exchangePid = await holder.WaitForBlocked(holder.Pid);
        using var replayClient = harness.Anonymous();
        var replaying = OAuthTestKit.Token(replayClient, OAuthTestKit.CodeForm(clientId, code, verifier));
        await holder.WaitForBlocked(exchangePid);
        await holder.Release();

        using var exchanged = await exchanging;
        Assert.Equal(HttpStatusCode.OK, exchanged.StatusCode);
        var pair = await exchanged.Content.ReadFromJsonAsync<JsonElement>();
        using var replayed = await replaying;
        Assert.Equal(HttpStatusCode.BadRequest, replayed.StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized,
            await OAuthTestKit.McpStatus(harness, pair.GetProperty("access_token").GetString()!));
        using var client = harness.Anonymous();
        Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            OAuthTestKit.RefreshForm(clientId, pair.GetProperty("refresh_token").GetString()!)));
    }

    [Fact]
    public async Task RevocationRequiresTheCredentialsTheNamedClientRegisteredWith()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var client = harness.Anonymous();
        var publicClient = await OAuthTestKit.RegisterClient(harness);
        var (confidentialId, secret) = await RegisterConfidential(client);
        var tokens = await OAuthTestKit.Authorize(harness, browser, household, publicClient);

        foreach (var form in new[]
                 {
                     new[] { ("client_id", "unknown") },
                     [("client_id", "unknown"), ("client_secret", secret)],
                     [("client_secret", secret)],
                     [("client_id", confidentialId)],
                     [("client_id", confidentialId), ("client_secret", "")],
                     [("client_id", confidentialId), ("client_secret", secret + "x")],
                     [("client_id", publicClient), ("client_secret", "anything")],
                 })
        {
            using var response = await Revoke(client, [("token", tokens.AccessToken), .. form]);
            Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
            Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
            Assert.Equal("invalid_client",
                (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString());
        }
        Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, tokens.AccessToken));

        using var unknown = await Revoke(client, ("token", "fd_oat_unknown"), ("client_id", confidentialId),
            ("client_secret", secret));
        Assert.Equal(HttpStatusCode.OK, unknown.StatusCode);
    }

    [Fact]
    public async Task OnlyTheAuthenticatedOwnerCanRevokeAConfidentialClientsTokens()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var client = harness.Anonymous();
        var publicClient = await OAuthTestKit.RegisterClient(harness);
        var (otherId, otherSecret) = await RegisterConfidential(client);
        var (ownerId, ownerSecret) = await RegisterConfidential(client);
        var tokens = await AuthorizeConfidential(harness, browser, household, ownerId, ownerSecret);

        foreach (var token in new[] { tokens.AccessToken, tokens.RefreshToken })
            foreach (var caller in new[]
                     {
                         Array.Empty<(string, string)>(),
                         [("client_id", publicClient)],
                         [("client_id", otherId), ("client_secret", otherSecret)],
                     })
            {
                using var response = await Revoke(client, [("token", token), .. caller]);
                Assert.Equal(HttpStatusCode.OK, response.StatusCode);
                Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, tokens.AccessToken));
            }

        using var revoked = await Revoke(client, ("token", tokens.RefreshToken), ("client_id", ownerId),
            ("client_secret", ownerSecret));
        Assert.Equal(HttpStatusCode.OK, revoked.StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, await OAuthTestKit.McpStatus(harness, tokens.AccessToken));
        Assert.Equal("invalid_client", await OAuthTestKit.TokenError(client, HttpStatusCode.Unauthorized,
            OAuthTestKit.RefreshForm(ownerId, tokens.RefreshToken)));
        Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            [.. OAuthTestKit.RefreshForm(ownerId, tokens.RefreshToken), ("client_secret", ownerSecret)]));
    }

    [Fact]
    public async Task APublicClientsTokenIsOnlyRevokedForItsOwnClientIdOrNone()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var client = harness.Anonymous();
        var otherPublic = await OAuthTestKit.RegisterClient(harness);
        var (confidentialId, secret) = await RegisterConfidential(client);
        var tokens = await OAuthTestKit.Authorize(harness, browser, household);

        foreach (var caller in new[]
                 {
                     new[] { ("client_id", otherPublic) },
                     [("client_id", confidentialId), ("client_secret", secret)],
                 })
        {
            using var response = await Revoke(client, [("token", tokens.AccessToken), .. caller]);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, tokens.AccessToken));
        }

        using var revoked = await Revoke(client, ("token", tokens.AccessToken), ("client_id", tokens.ClientId));
        Assert.Equal(HttpStatusCode.OK, revoked.StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, await OAuthTestKit.McpStatus(harness, tokens.AccessToken));
    }

    private static async Task<(string ClientId, string Secret)> RegisterConfidential(HttpClient client)
    {
        var registered = await OAuthTestKit.Register(client, new
        {
            redirect_uris = new[] { OAuthTestKit.Redirect }, token_endpoint_auth_method = "client_secret_post",
        });
        return (registered.GetProperty("client_id").GetString()!, registered.GetProperty("client_secret").GetString()!);
    }

    private static async Task<OAuthTokens> AuthorizeConfidential(McpTestHarness harness, HttpClient browser,
        Guid household, string clientId, string secret)
    {
        var (verifier, challenge) = OAuthTestKit.Pkce();
        var code = await OAuthTestKit.Code(browser, clientId, household, challenge);
        using var client = harness.Anonymous();
        var tokens = await OAuthTestKit.TokenOk(client,
            [.. OAuthTestKit.CodeForm(clientId, code, verifier), ("client_secret", secret)]);
        return new OAuthTokens(clientId, tokens.GetProperty("access_token").GetString()!,
            tokens.GetProperty("refresh_token").GetString()!);
    }

    private static async Task<Guid> GrantOf(McpTestHarness harness, string accessToken) =>
        await harness.Scalar<Guid>("SELECT grant_id FROM oauth_access_tokens WHERE token_hash = sha256(convert_to(@token, 'UTF8'))",
            ("token", accessToken));

    private static async Task<HttpResponseMessage> Revoke(HttpClient client, params (string Name, string Value)[] form)
    {
        using var content = new FormUrlEncodedContent(form.Select(pair => new KeyValuePair<string, string>(pair.Name, pair.Value)));
        return await client.PostAsync("/oauth/revoke", content);
    }

    /// <summary>
    /// Holds <c>FOR UPDATE</c> on a client row. Inserting a code or token for that client needs <c>FOR KEY SHARE</c> on
    /// it for the foreign key check, so issuance waits there with its grant, membership and row locks already taken.
    /// </summary>
    private sealed class IssuanceBlocker : IAsyncDisposable
    {
        private readonly McpTestHarness harness;
        private readonly NpgsqlConnection connection;
        private NpgsqlTransaction? transaction;

        private IssuanceBlocker(McpTestHarness harness, NpgsqlConnection connection, NpgsqlTransaction transaction, int pid)
        {
            this.harness = harness;
            this.connection = connection;
            this.transaction = transaction;
            Pid = pid;
        }

        public int Pid { get; }

        public static async Task<IssuanceBlocker> Hold(McpTestHarness harness, string clientId)
        {
            var connection = new NpgsqlConnection(harness.ConnectionString);
            await connection.OpenAsync();
            var transaction = await connection.BeginTransactionAsync();
            await using var command = new NpgsqlCommand(
                "SELECT pg_backend_pid() FROM oauth_clients WHERE client_id = @id FOR UPDATE", connection, transaction);
            command.Parameters.AddWithValue("id", clientId);
            return new IssuanceBlocker(harness, connection, transaction, (int)(await command.ExecuteScalarAsync())!);
        }

        /// <summary>Waits until some backend is blocked by <paramref name="blocker"/> and returns its pid.</summary>
        public async Task<int> WaitForBlocked(int blocker)
        {
            var deadline = DateTime.UtcNow.AddSeconds(15);
            while (true)
            {
                // pg_stat_activity is snapshotted per transaction, so poll outside the holding transaction.
                if (await harness.Scalar<int?>("SELECT pid FROM pg_stat_activity WHERE @blocker = ANY(pg_blocking_pids(pid)) LIMIT 1",
                        ("blocker", blocker)) is { } pid)
                    return pid;
                Assert.True(DateTime.UtcNow < deadline, $"No backend became blocked by {blocker}.");
                await Task.Delay(20);
            }
        }

        public async Task Release()
        {
            await transaction!.RollbackAsync();
            await transaction.DisposeAsync();
            transaction = null;
        }

        public async ValueTask DisposeAsync()
        {
            if (transaction is not null)
                await transaction.DisposeAsync();
            await connection.DisposeAsync();
        }
    }
}
