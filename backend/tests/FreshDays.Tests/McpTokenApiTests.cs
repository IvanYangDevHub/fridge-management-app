using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Xunit;

namespace FreshDays.Tests;

public class McpTokenApiTests
{
    [Fact]
    public async Task MigrationCreatesTheTokenTableWithoutAPlaintextColumn()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");

        Assert.Equal(10, await harness.Scalar<int>("SELECT max(version) FROM schema_migrations"));
        var columns = await harness.Scalar<string>("""
            SELECT string_agg(column_name || ':' || is_nullable, ',' ORDER BY column_name)
            FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'mcp_api_tokens';
            """);
        Assert.Equal("created_at:NO,household_id:NO,id:NO,last_used_at:YES,name:NO,revoked_at:YES,token_hash:NO,token_prefix:NO,user_id:NO",
            columns);
    }

    [Fact]
    public async Task CreatingATokenStoresOnlyItsHashAndReturnsThePlaintextOnce()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");

        using var response = await browser.PostAsJsonAsync(McpTestHarness.Tokens(household), new { name = "  Claude 桌面版  " });
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        var created = await response.Content.ReadFromJsonAsync<JsonElement>();
        var token = created.GetProperty("token").GetString()!;
        var prefix = created.GetProperty("tokenPrefix").GetString()!;
        Assert.Equal("Claude 桌面版", created.GetProperty("name").GetString());
        Assert.Equal("/mcp", created.GetProperty("mcpEndpoint").GetString());
        Assert.Equal(JsonValueKind.Null, created.GetProperty("lastUsedAt").ValueKind);
        Assert.Equal(McpTestHarness.Start, created.GetProperty("createdAt").GetDateTimeOffset());
        Assert.StartsWith("fd_mcp_", token);
        Assert.Equal(7 + 43, token.Length);
        Assert.Equal(token[..11], prefix);
        Assert.Equal(["createdAt", "id", "lastUsedAt", "mcpEndpoint", "name", "token", "tokenPrefix"],
            created.EnumerateObject().Select(property => property.Name).Order());

        var listed = Assert.Single((await browser.GetFromJsonAsync<JsonElement>(McpTestHarness.Tokens(household))).EnumerateArray());
        Assert.Equal(["createdAt", "id", "lastUsedAt", "name", "tokenPrefix"],
            listed.EnumerateObject().Select(property => property.Name).Order());
        Assert.Equal(created.GetProperty("id").GetGuid(), listed.GetProperty("id").GetGuid());
        Assert.Equal(prefix, listed.GetProperty("tokenPrefix").GetString());

        var hash = await harness.Scalar<byte[]>("SELECT token_hash FROM mcp_api_tokens");
        Assert.Equal(SHA256.HashData(Encoding.UTF8.GetBytes(token)), hash);
        Assert.Equal(0L, await harness.Scalar<long>(
            "SELECT count(*) FROM mcp_api_tokens AS t WHERE strpos(row_to_json(t)::text, @secret) > 0",
            ("secret", token[11..])));
        Assert.Equal(prefix, await harness.Scalar<string>("SELECT token_prefix FROM mcp_api_tokens"));
    }

    [Fact]
    public async Task TokenNamesAreValidatedAndActiveTokensAreCappedPerMemberAndHousehold()
    {
        await using var harness = await McpTestHarness.Create();
        using var alice = await harness.Browser("alice");
        using var bob = await harness.Browser("bob");
        var household = await McpTestHarness.CreateHousehold(alice, "Home");
        var other = await McpTestHarness.CreateHousehold(alice, "Office");
        await McpTestHarness.Join(alice, bob, household, "bob@gmail.com");
        var path = McpTestHarness.Tokens(household);

        foreach (var body in new[] { "{}", """{"name":null}""", """{"name":""}""", """{"name":"   "}""",
                     JsonSerializer.Serialize(new { name = new string('n', 51) }), """{"name":"a\u0000b"}""" })
        {
            using var content = new StringContent(body, Encoding.UTF8, "application/json");
            using var rejected = await alice.PostAsync(path, content);
            Assert.Equal(HttpStatusCode.BadRequest, rejected.StatusCode);
            Assert.Equal("invalid_name", (await rejected.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString());
        }

        var first = await McpTestHarness.CreateToken(alice, household, new string('n', 50));
        for (var index = 1; index < 10; index++)
            await McpTestHarness.CreateToken(alice, household, $"Agent {index}");
        using var capped = await alice.PostAsJsonAsync(path, new { name = "One too many" });
        Assert.Equal(HttpStatusCode.Conflict, capped.StatusCode);
        Assert.Equal("token_limit_reached", (await capped.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString());
        Assert.Equal(10, (await alice.GetFromJsonAsync<JsonElement>(path)).GetArrayLength());

        await McpTestHarness.CreateToken(bob, household, "Bob's agent");
        await McpTestHarness.CreateToken(alice, other, "Office agent");

        using var revoked = await alice.DeleteAsync($"{path}/{first.GetProperty("id").GetGuid()}");
        Assert.Equal(HttpStatusCode.NoContent, revoked.StatusCode);
        await McpTestHarness.CreateToken(alice, household, "Replacement");
    }

    [Fact]
    public async Task MembersListAndRevokeOnlyTheirOwnTokensInTheCurrentHousehold()
    {
        await using var harness = await McpTestHarness.Create();
        using var alice = await harness.Browser("alice");
        using var bob = await harness.Browser("bob");
        using var outsider = await harness.Browser("outsider");
        var household = await McpTestHarness.CreateHousehold(alice, "Home");
        var other = await McpTestHarness.CreateHousehold(alice, "Office");
        await McpTestHarness.Join(alice, bob, household, "bob@gmail.com");
        var path = McpTestHarness.Tokens(household);
        harness.Clock.Now = McpTestHarness.Start.AddMinutes(1);
        var older = await McpTestHarness.CreateToken(alice, household, "Older");
        harness.Clock.Now = McpTestHarness.Start.AddMinutes(2);
        var aliceToken = await McpTestHarness.CreateToken(alice, household, "Alice");
        var bobToken = await McpTestHarness.CreateToken(bob, household, "Bob");
        var officeToken = await McpTestHarness.CreateToken(alice, other, "Office");

        Assert.Equal(["Alice", "Older"], Names(await alice.GetFromJsonAsync<JsonElement>(path)));
        Assert.Equal(["Bob"], Names(await bob.GetFromJsonAsync<JsonElement>(path)));
        Assert.Equal(["Office"], Names(await alice.GetFromJsonAsync<JsonElement>(McpTestHarness.Tokens(other))));

        var aliceId = aliceToken.GetProperty("id").GetGuid();
        Assert.Equal(HttpStatusCode.NotFound, (await bob.DeleteAsync($"{path}/{aliceId}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound,
            (await alice.DeleteAsync($"{path}/{officeToken.GetProperty("id").GetGuid()}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await alice.DeleteAsync($"{path}/{Guid.NewGuid()}")).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await alice.DeleteAsync($"{path}/{aliceId}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await alice.DeleteAsync($"{path}/{aliceId}")).StatusCode);
        Assert.Equal(["Older"], Names(await alice.GetFromJsonAsync<JsonElement>(path)));
        Assert.Equal(["Bob"], Names(await bob.GetFromJsonAsync<JsonElement>(path)));
        Assert.NotEqual(default, older.GetProperty("id").GetGuid());
        Assert.NotEqual(default, bobToken.GetProperty("id").GetGuid());

        Assert.Equal(HttpStatusCode.Forbidden, (await outsider.GetAsync(path)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await outsider.PostAsJsonAsync(path, new { name = "Intruder" })).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden,
            (await outsider.DeleteAsync($"{path}/{bobToken.GetProperty("id").GetGuid()}")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await alice.GetAsync(McpTestHarness.Tokens(Guid.NewGuid()))).StatusCode);
    }

    [Fact]
    public async Task TokenManagementRequiresASameOriginSessionAndRejectsBearerTokens()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        using var anonymous = harness.Anonymous();
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var path = McpTestHarness.Tokens(household);
        var created = await McpTestHarness.CreateToken(browser, household);
        var item = $"{path}/{created.GetProperty("id").GetGuid()}";

        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.GetAsync(path)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.PostAsJsonAsync(path, new { name = "x" })).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.DeleteAsync(item)).StatusCode);

        using var bearer = harness.Agent(created.GetProperty("token").GetString());
        Assert.Equal(HttpStatusCode.Unauthorized, (await bearer.GetAsync(path)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await bearer.PostAsJsonAsync(path, new { name = "x" })).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await bearer.GetAsync($"/api/households/{household}/inventory")).StatusCode);

        foreach (var site in new[] { "cross-site", "same-site" })
        {
            using var post = new HttpRequestMessage(HttpMethod.Post, path) { Content = JsonContent.Create(new { name = "CSRF" }) };
            post.Headers.Add("Sec-Fetch-Site", site);
            Assert.Equal(HttpStatusCode.Unauthorized, (await browser.SendAsync(post)).StatusCode);
            using var delete = new HttpRequestMessage(HttpMethod.Delete, item);
            delete.Headers.Add("Sec-Fetch-Site", site);
            Assert.Equal(HttpStatusCode.Unauthorized, (await browser.SendAsync(delete)).StatusCode);
        }

        using var sameOrigin = new HttpRequestMessage(HttpMethod.Post, path) { Content = JsonContent.Create(new { name = "Same origin" }) };
        sameOrigin.Headers.Add("Sec-Fetch-Site", "same-origin");
        Assert.Equal(HttpStatusCode.Created, (await browser.SendAsync(sameOrigin)).StatusCode);
        Assert.Equal(2, (await browser.GetFromJsonAsync<JsonElement>(path)).GetArrayLength());
    }

    [Fact]
    public async Task TokenPlaintextNeverAppearsOutsideTheCreationResponse()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var created = await McpTestHarness.CreateToken(browser, household);
        var token = created.GetProperty("token").GetString()!;
        using var agent = harness.Agent(token);
        await harness.Rpc(agent, "tools/list");

        var listing = await browser.GetStringAsync(McpTestHarness.Tokens(household));
        Assert.DoesNotContain(token[11..], listing);
        using var revoked = await browser.DeleteAsync($"{McpTestHarness.Tokens(household)}/{created.GetProperty("id").GetGuid()}");
        Assert.DoesNotContain(token[11..], await revoked.Content.ReadAsStringAsync());
        using var rejected = await harness.Post(agent, "tools/list");
        Assert.Equal(HttpStatusCode.Unauthorized, rejected.StatusCode);
        Assert.DoesNotContain(token[11..], await rejected.Content.ReadAsStringAsync());
        Assert.DoesNotContain(token[11..], rejected.Headers.WwwAuthenticate.ToString());
    }

    private static string[] Names(JsonElement tokens) =>
        tokens.EnumerateArray().Select(token => token.GetProperty("name").GetString()!).ToArray();
}
