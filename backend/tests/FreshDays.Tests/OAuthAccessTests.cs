using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Npgsql;
using Xunit;

namespace FreshDays.Tests;

public class OAuthAccessTests
{
    private const string Challenge =
        "Bearer realm=\"FreshDays MCP\", resource_metadata=\"https://localhost/.well-known/oauth-protected-resource\"";

    [Fact]
    public async Task UnauthenticatedMcpRequestsPointAtTheProtectedResourceMetadata()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var tokens = await OAuthTestKit.Authorize(harness, browser, household);
        harness.Clock.Now = McpTestHarness.Start.AddHours(2);

        foreach (var token in new[] { null, "fd_mcp_unknown", "fd_oat_unknown", "unprefixed-token", tokens.AccessToken,
                     tokens.RefreshToken })
        {
            using var agent = harness.Agent(token);
            using var response = await harness.Post(agent, "tools/list");
            Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
            Assert.Equal(Challenge, response.Headers.WwwAuthenticate.ToString());
        }

        using var proxied = harness.Agent(null);
        proxied.DefaultRequestHeaders.Add("X-Forwarded-Proto", "http");
        using var behindProxy = await harness.Post(proxied, "tools/list");
        Assert.Equal(Challenge.Replace("https:", "http:"), behindProxy.Headers.WwwAuthenticate.ToString());
    }

    [Fact]
    public async Task OAuthAndPersonalTokensWorkSideBySideInTheirOwnHouseholds()
    {
        await using var harness = await McpTestHarness.Create();
        using var alice = await harness.Browser("alice");
        var home = await McpTestHarness.CreateHousehold(alice, "Home");
        var office = await McpTestHarness.CreateHousehold(alice, "Office");
        var oauth = await OAuthTestKit.Authorize(harness, alice, home);
        using var oauthAgent = harness.Agent(oauth.AccessToken);
        using var personalAgent = await harness.Agent(alice, office);

        harness.Clock.Now = McpTestHarness.Start.AddMinutes(5);
        await harness.Call(oauthAgent, "add_inventory_item", new { name = "Home milk" });
        await harness.Call(personalAgent, "add_shopping_item", new { name = "Office coffee" });

        Assert.Equal(["Home milk"], Names(await harness.Call(oauthAgent, "list_inventory")));
        Assert.Empty(Names(await harness.Call(oauthAgent, "list_shopping_items")));
        Assert.Empty(Names(await harness.Call(personalAgent, "list_inventory")));
        Assert.Equal(["Office coffee"], Names(await harness.Call(personalAgent, "list_shopping_items")));
        var tools = (await harness.Rpc(oauthAgent, "tools/list")).GetProperty("tools").GetArrayLength();
        Assert.Equal(10, tools);
        Assert.Equal(harness.Clock.Now.UtcDateTime, await harness.Scalar<DateTime>(
            "SELECT last_used_at FROM oauth_access_tokens WHERE token_hash = sha256(convert_to(@token, 'UTF8'))",
            ("token", oauth.AccessToken)));
        Assert.Equal(harness.Clock.Now.UtcDateTime, await harness.Scalar<DateTime>("SELECT last_used_at FROM mcp_api_tokens"));
    }

    public static TheoryData<string> MembershipLosses() => ["removed", "left", "household deleted", "account deleted"];

    [Theory]
    [MemberData(nameof(MembershipLosses))]
    public async Task LosingTheMembershipDeletesEveryCodeAndTokenAtOnce(string loss)
    {
        await using var harness = await McpTestHarness.Create();
        using var owner = await harness.Browser("owner");
        using var bob = await harness.Browser("bob");
        var household = await McpTestHarness.CreateHousehold(loss == "household deleted" ? bob : owner, "Home");
        if (loss != "household deleted")
            await McpTestHarness.Join(owner, bob, household, "bob@gmail.com");
        var kept = await McpTestHarness.CreateHousehold(owner, "Kept");
        var ownerTokens = await OAuthTestKit.Authorize(harness, owner, kept);
        var tokens = await OAuthTestKit.Authorize(harness, bob, household);
        var (verifier, challenge) = OAuthTestKit.Pkce();
        var pending = await OAuthTestKit.Code(bob, tokens.ClientId, household, challenge);
        var bobId = await McpTestHarness.UserId(bob);

        using var lost = loss switch
        {
            "removed" => await owner.DeleteAsync($"/api/households/{household}/members/{bobId}"),
            "left" => await bob.DeleteAsync($"/api/households/{household}/members/me"),
            "household deleted" => await bob.DeleteAsync($"/api/households/{household}?confirm=true"),
            _ => await bob.DeleteAsync("/api/auth/account?confirm=true"),
        };
        Assert.Equal(HttpStatusCode.NoContent, lost.StatusCode);

        Assert.Equal(HttpStatusCode.Unauthorized, await OAuthTestKit.McpStatus(harness, tokens.AccessToken));
        using var client = harness.Anonymous();
        Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            OAuthTestKit.RefreshForm(tokens.ClientId, tokens.RefreshToken)));
        Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            OAuthTestKit.CodeForm(tokens.ClientId, pending, verifier)));
        foreach (var table in new[] { "oauth_authorization_codes", "oauth_access_tokens", "oauth_refresh_tokens" })
            Assert.Equal(0L, await harness.Scalar<long>($"SELECT count(*) FROM {table} WHERE user_id = @user", ("user", bobId)));
        Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, ownerTokens.AccessToken));
    }

    [Fact]
    public async Task RejoiningAHouseholdDoesNotReviveOldGrants()
    {
        await using var harness = await McpTestHarness.Create();
        using var owner = await harness.Browser("owner");
        using var bob = await harness.Browser("bob");
        var household = await McpTestHarness.CreateHousehold(owner, "Home");
        await McpTestHarness.Join(owner, bob, household, "bob@gmail.com");
        var tokens = await OAuthTestKit.Authorize(harness, bob, household);
        Assert.Equal(HttpStatusCode.NoContent,
            (await bob.DeleteAsync($"/api/households/{household}/members/me")).StatusCode);

        await McpTestHarness.Join(owner, bob, household, "bob@gmail.com");

        Assert.Equal(HttpStatusCode.Unauthorized, await OAuthTestKit.McpStatus(harness, tokens.AccessToken));
        using var client = harness.Anonymous();
        Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            OAuthTestKit.RefreshForm(tokens.ClientId, tokens.RefreshToken)));
        Assert.Empty((await bob.GetFromJsonAsync<JsonElement>(OAuthTestKit.Grants(household))).EnumerateArray());
    }

    [Fact]
    public async Task MembersListTheirOwnActiveGrantsNewestFirst()
    {
        await using var harness = await McpTestHarness.Create();
        using var alice = await harness.Browser("alice");
        using var bob = await harness.Browser("bob");
        var household = await McpTestHarness.CreateHousehold(alice, "Home");
        var other = await McpTestHarness.CreateHousehold(alice, "Office");
        await McpTestHarness.Join(alice, bob, household, "bob@gmail.com");
        using var anonymous = harness.Anonymous();
        var cursor = (await OAuthTestKit.Register(anonymous, new { redirect_uris = new[] { OAuthTestKit.Redirect }, client_name = "Cursor" }))
            .GetProperty("client_id").GetString()!;

        var older = await OAuthTestKit.Authorize(harness, alice, household);
        harness.Clock.Now = McpTestHarness.Start.AddMinutes(10);
        var newer = await OAuthTestKit.Authorize(harness, alice, household, cursor);
        await OAuthTestKit.Authorize(harness, bob, household, cursor);
        await OAuthTestKit.Authorize(harness, alice, other, cursor);

        var grants = (await alice.GetFromJsonAsync<JsonElement>(OAuthTestKit.Grants(household))).EnumerateArray().ToArray();
        Assert.Equal(["Cursor", "Claude"], grants.Select(grant => grant.GetProperty("clientName").GetString()));
        Assert.Equal(["clientId", "clientName", "createdAt", "expiresAt", "grantId", "lastUsedAt", "scopes"],
            grants[0].EnumerateObject().Select(property => property.Name).Order());
        Assert.Equal(cursor, grants[0].GetProperty("clientId").GetString());
        Assert.Equal(["mcp"], OAuthRegistrationTests.Strings(grants[0].GetProperty("scopes")));
        Assert.Equal(McpTestHarness.Start.AddMinutes(10), grants[0].GetProperty("createdAt").GetDateTimeOffset());
        Assert.Equal(McpTestHarness.Start.AddMinutes(10).AddDays(30), grants[0].GetProperty("expiresAt").GetDateTimeOffset());
        Assert.Equal(JsonValueKind.Null, grants[0].GetProperty("lastUsedAt").ValueKind);
        Assert.Equal(await harness.Scalar<Guid>("""
            SELECT grant_id FROM oauth_access_tokens WHERE token_hash = sha256(convert_to(@token, 'UTF8'))
            """, ("token", newer.AccessToken)), grants[0].GetProperty("grantId").GetGuid());

        harness.Clock.Now = McpTestHarness.Start.AddMinutes(20);
        Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, older.AccessToken));
        var olderGrant = await Single(alice, household, "Claude");
        Assert.Equal(McpTestHarness.Start.AddMinutes(20), olderGrant.GetProperty("lastUsedAt").GetDateTimeOffset());
        Assert.Equal(McpTestHarness.Start, olderGrant.GetProperty("createdAt").GetDateTimeOffset());

        harness.Clock.Now = McpTestHarness.Start.AddDays(2);
        await OAuthTestKit.Refresh(harness, older);
        olderGrant = await Single(alice, household, "Claude");
        Assert.Equal(McpTestHarness.Start.AddDays(2), olderGrant.GetProperty("lastUsedAt").GetDateTimeOffset());
        Assert.Equal(McpTestHarness.Start.AddDays(32), olderGrant.GetProperty("expiresAt").GetDateTimeOffset());
        Assert.Equal(McpTestHarness.Start, olderGrant.GetProperty("createdAt").GetDateTimeOffset());

        Assert.Single((await bob.GetFromJsonAsync<JsonElement>(OAuthTestKit.Grants(household))).EnumerateArray());
        Assert.Single((await alice.GetFromJsonAsync<JsonElement>(OAuthTestKit.Grants(other))).EnumerateArray());

        // The newer grant was never refreshed and disappears after 30 days without use.
        harness.Clock.Now = McpTestHarness.Start.AddMinutes(10).AddDays(30);
        using var aliceLater = await harness.Browser("alice");
        Assert.Equal(["Claude"], (await aliceLater.GetFromJsonAsync<JsonElement>(OAuthTestKit.Grants(household))).EnumerateArray()
            .Select(grant => grant.GetProperty("clientName").GetString()));
    }

    [Fact]
    public async Task GrantsListFallsBackToTheFirstTokenWhenTheCodeIsGone()
    {
        await using var harness = await McpTestHarness.Create();
        using var alice = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(alice, "Home");
        var older = await OAuthTestKit.Authorize(harness, alice, household);
        harness.Clock.Now = McpTestHarness.Start.AddMinutes(5);
        var newer = await OAuthTestKit.Authorize(harness, alice, household);
        harness.Clock.Now = McpTestHarness.Start.AddMinutes(10);
        await OAuthTestKit.Refresh(harness, older);
        await harness.Scalar<object>("DELETE FROM oauth_authorization_codes");

        var grants = (await alice.GetFromJsonAsync<JsonElement>(OAuthTestKit.Grants(household))).EnumerateArray().ToArray();
        Assert.Equal([newer.ClientId, older.ClientId], grants.Select(grant => grant.GetProperty("clientId").GetString()));
        Assert.Equal(McpTestHarness.Start, grants[1].GetProperty("createdAt").GetDateTimeOffset());
    }

    [Fact]
    public async Task RevokingAGrantRemovesEveryTokenOfItAndOnlyItsOwnerCanDoIt()
    {
        await using var harness = await McpTestHarness.Create();
        using var alice = await harness.Browser("alice");
        using var bob = await harness.Browser("bob");
        using var outsider = await harness.Browser("outsider");
        using var anonymous = harness.Anonymous();
        var household = await McpTestHarness.CreateHousehold(alice, "Home");
        var other = await McpTestHarness.CreateHousehold(alice, "Office");
        await McpTestHarness.Join(alice, bob, household, "bob@gmail.com");
        var tokens = await OAuthTestKit.Authorize(harness, bob, household);
        var rotated = await OAuthTestKit.Refresh(harness, tokens);
        var kept = await OAuthTestKit.Authorize(harness, bob, household, tokens.ClientId);
        var grantId = await harness.Scalar<Guid>("""
            SELECT grant_id FROM oauth_access_tokens WHERE token_hash = sha256(convert_to(@token, 'UTF8'))
            """, ("token", tokens.AccessToken));
        await Single(bob, household, "Claude", 2);
        var path = $"{OAuthTestKit.Grants(household)}/{grantId}";

        Assert.Equal(HttpStatusCode.NotFound, (await alice.DeleteAsync(path)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await alice.DeleteAsync($"{OAuthTestKit.Grants(other)}/{grantId}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await bob.DeleteAsync($"{OAuthTestKit.Grants(household)}/{Guid.NewGuid()}")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await outsider.DeleteAsync(path)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await outsider.GetAsync(OAuthTestKit.Grants(household))).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.GetAsync(OAuthTestKit.Grants(household))).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.DeleteAsync(path)).StatusCode);
        using var crossSite = new HttpRequestMessage(HttpMethod.Delete, path);
        crossSite.Headers.Add("Sec-Fetch-Site", "cross-site");
        Assert.Equal(HttpStatusCode.Unauthorized, (await bob.SendAsync(crossSite)).StatusCode);

        using var listed = await bob.GetAsync(OAuthTestKit.Grants(household));
        Assert.Equal("no-store", listed.Headers.CacheControl?.ToString());
        using var revoked = await bob.DeleteAsync(path);
        Assert.Equal(HttpStatusCode.NoContent, revoked.StatusCode);
        Assert.Equal("no-store", revoked.Headers.CacheControl?.ToString());
        Assert.Equal(HttpStatusCode.NotFound, (await bob.DeleteAsync(path)).StatusCode);

        foreach (var token in new[] { tokens.AccessToken, rotated.AccessToken })
            Assert.Equal(HttpStatusCode.Unauthorized, await OAuthTestKit.McpStatus(harness, token));
        using var client = harness.Anonymous();
        Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            OAuthTestKit.RefreshForm(tokens.ClientId, rotated.RefreshToken)));
        Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, kept.AccessToken));
        Assert.Single((await bob.GetFromJsonAsync<JsonElement>(OAuthTestKit.Grants(household))).EnumerateArray());

        harness.Clock.Now = McpTestHarness.Start.AddDays(31);
        var expired = (await harness.Scalar<Guid>("""
            SELECT grant_id FROM oauth_access_tokens WHERE token_hash = sha256(convert_to(@token, 'UTF8'))
            """, ("token", kept.AccessToken)));
        using var bobLater = await harness.Browser("bob");
        Assert.Equal(HttpStatusCode.NotFound, (await bobLater.DeleteAsync($"{OAuthTestKit.Grants(household)}/{expired}")).StatusCode);
    }

    [Fact]
    public async Task TheDatabaseNeverHoldsAPlaintextCodeTokenOrSecret()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var client = harness.Anonymous();
        var registered = await OAuthTestKit.Register(client, new
        {
            redirect_uris = new[] { OAuthTestKit.Redirect }, token_endpoint_auth_method = "client_secret_post",
        });
        var clientId = registered.GetProperty("client_id").GetString()!;
        var secret = registered.GetProperty("client_secret").GetString()!;
        var (verifier, challenge) = OAuthTestKit.Pkce();
        var code = await OAuthTestKit.Code(browser, clientId, household, challenge);
        var issued = await OAuthTestKit.TokenOk(client, [.. OAuthTestKit.CodeForm(clientId, code, verifier), ("client_secret", secret)]);
        var refreshed = await OAuthTestKit.TokenOk(client,
            [.. OAuthTestKit.RefreshForm(clientId, issued.GetProperty("refresh_token").GetString()!), ("client_secret", secret)]);
        var (_, pendingChallenge) = OAuthTestKit.Pkce();
        var pending = await OAuthTestKit.Code(browser, clientId, household, pendingChallenge);

        var secrets = new[]
        {
            secret, code, pending, verifier, issued.GetProperty("access_token").GetString()!,
            issued.GetProperty("refresh_token").GetString()!, refreshed.GetProperty("access_token").GetString()!,
            refreshed.GetProperty("refresh_token").GetString()!,
        };
        foreach (var value in secrets)
            foreach (var table in new[] { "oauth_clients", "oauth_authorization_codes", "oauth_access_tokens", "oauth_refresh_tokens" })
                Assert.Equal(0L, await harness.Scalar<long>(
                    $"SELECT count(*) FROM {table} AS t WHERE strpos(row_to_json(t)::text, @value) > 0", ("value", value[7..])));
        Assert.Equal(2L, await harness.Scalar<long>("SELECT count(*) FROM oauth_access_tokens"));
    }

    [Fact]
    public async Task TheOAuthMigrationRunsOnFreshAndExistingDatabasesAndIsIdempotent()
    {
        await using var database = new PostgresTestDatabase();
        await database.Initialize();
        await using var source = NpgsqlDataSource.Create(database.IsolatedConnectionString);
        await PostgresMigrations.Apply(source);
        await PostgresMigrations.Apply(source);
        Assert.Equal("1,2,3,4,5,6,7,8,9,10", await Scalar<string>(source,
            "SELECT string_agg(version::text, ',' ORDER BY version) FROM schema_migrations"));
        Assert.Equal("oauth_access_tokens:client_id,created_at,expires_at,grant_id,household_id,last_used_at,resource,revoked_at,scopes,token_hash,user_id;" +
            "oauth_authorization_codes:client_id,code_challenge,code_challenge_method,code_hash,created_at,expires_at,grant_id,household_id,redirect_uri,resource,scopes,used_at,user_id;" +
            "oauth_clients:client_id,client_name,client_secret_hash,created_at,redirect_uris,token_endpoint_auth_method;" +
            "oauth_refresh_tokens:client_id,created_at,expires_at,grant_id,household_id,last_used_at,resource,revoked_at,rotated_at,scopes,token_hash,user_id",
            await Scalar<string>(source, """
                SELECT string_agg(table_name || ':' || columns, ';' ORDER BY table_name) FROM (
                    SELECT table_name, string_agg(column_name, ',' ORDER BY column_name) AS columns
                    FROM information_schema.columns
                    WHERE table_schema = current_schema() AND table_name LIKE 'oauth\_%'
                    GROUP BY table_name) AS tables
                """));
        Assert.Equal("BYTEA", (await Scalar<string>(source, """
            SELECT string_agg(DISTINCT data_type, ',') FROM information_schema.columns
            WHERE table_schema = current_schema() AND column_name IN ('code_hash', 'token_hash', 'client_secret_hash')
                AND table_name LIKE 'oauth\_%'
            """))!.ToUpperInvariant());

        // An existing database at version 7 keeps its data and gains only the OAuth tables.
        await Scalar<object>(source, AdminTestKit.DowngradeToVersion9);
        await Scalar<object>(source, """
            DROP TABLE oauth_refresh_tokens, oauth_access_tokens, oauth_authorization_codes, oauth_clients;
            ALTER TABLE users DROP COLUMN display_name, DROP COLUMN avatar_id;
            ALTER TABLE household_members DROP COLUMN role_label;
            DELETE FROM schema_migrations WHERE version >= 8;
            INSERT INTO users (id, google_sub, email) VALUES ('11111111-1111-1111-1111-111111111111', 'sub', 'a@example.com');
            INSERT INTO households (id, name) VALUES ('22222222-2222-2222-2222-222222222222', 'Home');
            INSERT INTO household_members (household_id, user_id, role) VALUES ('22222222-2222-2222-2222-222222222222', '11111111-1111-1111-1111-111111111111', 'owner');
            """);
        await PostgresMigrations.Apply(source);
        await PostgresMigrations.Apply(source);
        Assert.Equal(10, await Scalar<int>(source, "SELECT max(version) FROM schema_migrations"));
        Assert.Equal(1L, await Scalar<long>(source, "SELECT count(*) FROM household_members"));
        Assert.Equal(4L, await Scalar<long>(source,
            "SELECT count(*) FROM information_schema.tables WHERE table_schema = current_schema() AND table_name LIKE 'oauth\\_%'"));
    }

    private static async Task<T?> Scalar<T>(NpgsqlDataSource source, string sql)
    {
        await using var command = source.CreateCommand(sql);
        var result = await command.ExecuteScalarAsync();
        return result is DBNull or null ? default : (T)result;
    }

    private static async Task<JsonElement> Single(HttpClient browser, Guid household, string clientName, int count = 1)
    {
        var grants = (await browser.GetFromJsonAsync<JsonElement>(OAuthTestKit.Grants(household))).EnumerateArray()
            .Where(grant => grant.GetProperty("clientName").GetString() == clientName).ToArray();
        Assert.Equal(count, grants.Length);
        return grants.MinBy(grant => grant.GetProperty("createdAt").GetDateTimeOffset());
    }

    private static string[] Names(JsonElement payload) =>
        payload.GetProperty("items").EnumerateArray().Select(item => item.GetProperty("name").GetString()!).ToArray();
}
