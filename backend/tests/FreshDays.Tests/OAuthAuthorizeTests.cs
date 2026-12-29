using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Xunit;

namespace FreshDays.Tests;

public class OAuthAuthorizeTests
{
    [Fact]
    public async Task DecisionRequiresAValidExpectedUserId()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var query = OAuthTestKit.AuthorizeQuery(await OAuthTestKit.RegisterClient(harness), OAuthTestKit.Pkce().Challenge);
        var userId = await McpTestHarness.UserId(browser);
        var decision = JsonSerializer.SerializeToNode(OAuthTestKit.DecisionBody(query, true, household, userId))!.AsObject();
        decision.Remove("expectedUserId");
        foreach (var value in new string?[] { null, "null", "\"\"", "\"   \"", "\"bad\"", "42" })
        {
            if (value != null)
                decision["expectedUserId"] = System.Text.Json.Nodes.JsonNode.Parse(value);
            using var response = await browser.PostAsJsonAsync("/api/oauth/authorize/decision", decision);
            Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
            var body = await response.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal("invalid_request", body.GetProperty("error").GetString());
            Assert.Equal(JsonValueKind.Null, body.GetProperty("redirectTo").ValueKind);
        }
        Assert.Equal(0L, await harness.Scalar<long>("SELECT count(*) FROM oauth_authorization_codes"));

        decision["expectedUserId"] = userId.ToString("B").ToUpperInvariant();
        using var matching = await browser.PostAsJsonAsync("/api/oauth/authorize/decision", decision);
        Assert.Equal(HttpStatusCode.OK, matching.StatusCode);
    }

    [Fact]
    public async Task AccountChangeStopsApprovalAndDenialBeforeHouseholdChecks()
    {
        await using var harness = await McpTestHarness.Create();
        using var alice = await harness.Browser("alice");
        using var bob = await harness.Browser("bob");
        var expected = await McpTestHarness.UserId(alice);
        var home = await McpTestHarness.CreateHousehold(bob, "Home");
        var query = OAuthTestKit.AuthorizeQuery(await OAuthTestKit.RegisterClient(harness), OAuthTestKit.Pkce().Challenge);
        foreach (var (approved, household) in new (bool, Guid?)[] { (true, home), (false, null), (true, null), (true, Guid.NewGuid()) })
        {
            using var response = await bob.PostAsJsonAsync("/api/oauth/authorize/decision",
                OAuthTestKit.DecisionBody(query, approved, household, expected));
            Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
            var body = await response.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal("account_changed", body.GetProperty("error").GetString());
            Assert.Equal("登入帳號已變更，請重新確認授權。", body.GetProperty("errorDescription").GetString());
            Assert.Equal(JsonValueKind.Null, body.GetProperty("redirectTo").ValueKind);
        }
        Assert.Equal(0L, await harness.Scalar<long>("SELECT count(*) FROM oauth_authorization_codes"));
    }

    [Fact]
    public async Task LegacyReservedRedirectIsRejectedBeforeOtherOAuthErrorsOrAccountComparison()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var home = await McpTestHarness.CreateHousehold(browser, "Home");
        const string redirect = OAuthTestKit.Redirect + "?foo=1&%73tate=old";
        var clientId = await harness.Scalar<string>("""
            INSERT INTO oauth_clients (client_id, client_name, redirect_uris, token_endpoint_auth_method, created_at)
            VALUES ('legacy', 'Legacy', ARRAY[@uri], 'none', now()) RETURNING client_id
            """, ("uri", redirect));
        var query = OAuthTestKit.AuthorizeQuery(clientId!, OAuthTestKit.Pkce().Challenge, redirect);
        AssertReserved(await ContextError(browser, query));
        using var response = await OAuthTestKit.Decide(browser, query, true, home);
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        AssertReserved(await response.Content.ReadFromJsonAsync<JsonElement>());
        query["scope"] = "invalid";
        using var stale = await browser.PostAsJsonAsync("/api/oauth/authorize/decision",
            OAuthTestKit.DecisionBody(query, false, null, Guid.NewGuid()));
        Assert.Equal(HttpStatusCode.BadRequest, stale.StatusCode);
        AssertReserved(await stale.Content.ReadFromJsonAsync<JsonElement>());
        Assert.Equal(0L, await harness.Scalar<long>("SELECT count(*) FROM oauth_authorization_codes"));

        static void AssertReserved(JsonElement body)
        {
            Assert.Equal("invalid_redirect_uri", body.GetProperty("error").GetString());
            Assert.Equal(JsonValueKind.Null, body.GetProperty("redirectTo").ValueKind);
        }
    }

    [Fact]
    public async Task ContextRejectsUnknownClientsAndRedirectsWithoutEverRedirecting()
    {
        await using var harness = await McpTestHarness.Create();
        using var anonymous = harness.Anonymous();
        var clientId = await OAuthTestKit.RegisterClient(harness);
        var (_, challenge) = OAuthTestKit.Pkce();

        foreach (var (overrides, error) in new[]
                 {
                     (new[] { ("client_id", (string?)null) }, "invalid_client"),
                     ([("client_id", "unknown-client")], "invalid_client"),
                     ([("redirect_uri", null)], "invalid_redirect_uri"),
                     ([("redirect_uri", "https://evil.example/callback")], "invalid_redirect_uri"),
                     ([("redirect_uri", "http://127.0.0.1:33418/other")], "invalid_redirect_uri"),
                     ([("redirect_uri", "http://localhost:33418/callback")], "invalid_redirect_uri"),
                     ([("redirect_uri", OAuthTestKit.Redirect + "#x")], "invalid_redirect_uri"),
                 })
        {
            var body = await ContextError(anonymous, OAuthTestKit.AuthorizeQuery(clientId, challenge, overrides: overrides));
            Assert.Equal(error, body.GetProperty("error").GetString());
            Assert.Equal(JsonValueKind.Null, body.GetProperty("redirectTo").ValueKind);
        }
    }

    [Fact]
    public async Task RepeatedAuthorizationParametersAreRejectedWithoutRedirecting()
    {
        await using var harness = await McpTestHarness.Create();
        using var anonymous = harness.Anonymous();
        using var browser = await harness.Browser("alice");
        var clientId = await OAuthTestKit.RegisterClient(harness);
        var (_, challenge) = OAuthTestKit.Pkce();
        var query = OAuthTestKit.AuthorizeQuery(clientId, challenge);
        foreach (var (name, value) in query)
        {
            using var response = await anonymous.GetAsync(OAuthTestKit.ContextPath(query) + $"&{name}={Uri.EscapeDataString(value!)}");
            await AssertInvalid(response);
        }

        var decision = JsonSerializer.Serialize(OAuthTestKit.DecisionBody(query, false, null, await McpTestHarness.UserId(browser)));
        foreach (var json in new[] { "[]", decision.Replace("\"approved\":false", "\"approved\":1"), decision.Insert(1, "\"ExpectedUserId\":null,"), decision.Insert(1, "\"clientId\":null,"),
                     decision.Insert(1, "\"redirectUri\":null,"), decision.Insert(1, "\"scope\":null,"),
                     decision.Insert(1, "\"State\":null,"), decision.Insert(1, "\"approved\":true,") })
        {
            using var content = new StringContent(json, Encoding.UTF8, "application/json");
            using var response = await browser.PostAsync("/api/oauth/authorize/decision", content);
            await AssertInvalid(response);
        }

        static async Task AssertInvalid(HttpResponseMessage response)
        {
            Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
            var body = await response.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal("invalid_request", body.GetProperty("error").GetString());
            Assert.Equal(JsonValueKind.Null, body.GetProperty("redirectTo").ValueKind);
        }
    }

    [Fact]
    public async Task ContextRejectsInvalidParametersBeforeCheckingTheSessionAndOffersARedirectBack()
    {
        await using var harness = await McpTestHarness.Create();
        using var anonymous = harness.Anonymous();
        var clientId = await OAuthTestKit.RegisterClient(harness);
        var (_, challenge) = OAuthTestKit.Pkce();

        foreach (var (name, value, error) in new[]
                 {
                     ("response_type", (string?)"token", "unsupported_response_type"),
                     ("response_type", null, "unsupported_response_type"),
                     ("code_challenge", null, "invalid_request"),
                     ("code_challenge", challenge[..42], "invalid_request"),
                     ("code_challenge", new string('a', 129), "invalid_request"),
                     ("code_challenge", challenge[..42] + "+", "invalid_request"),
                     ("code_challenge_method", "plain", "invalid_request"),
                     ("code_challenge_method", null, "invalid_request"),
                     ("scope", "mcp admin", "invalid_scope"),
                     ("scope", "household:daily", "invalid_scope"),
                     ("resource", "https://localhost/api", "invalid_target"),
                     ("resource", "https://evil.example/mcp", "invalid_target"),
                     ("resource", "", "invalid_target"),
                 })
        {
            var body = await ContextError(anonymous, OAuthTestKit.AuthorizeQuery(clientId, challenge, overrides: (name, value)));
            Assert.Equal(error, body.GetProperty("error").GetString());
            var redirect = OAuthTestKit.RedirectQuery(body.GetProperty("redirectTo").GetString()!);
            Assert.StartsWith(OAuthTestKit.Redirect + "?", body.GetProperty("redirectTo").GetString());
            Assert.Equal(error, redirect["error"]);
            Assert.Equal("xyz-state", redirect["state"]);
            Assert.False(string.IsNullOrEmpty(redirect["error_description"]));
            Assert.False(redirect.ContainsKey("code"));
        }

        var stateless = await ContextError(anonymous,
            OAuthTestKit.AuthorizeQuery(clientId, challenge, overrides: [("state", null), ("scope", "admin")]));
        Assert.False(OAuthTestKit.RedirectQuery(stateless.GetProperty("redirectTo").GetString()!).ContainsKey("state"));
    }

    [Fact]
    public async Task ContextRequiresASessionAndListsTheUsersHouseholds()
    {
        await using var harness = await McpTestHarness.Create();
        using var anonymous = harness.Anonymous();
        using var alice = await harness.Browser("alice");
        using var bob = await harness.Browser("bob");
        var home = await McpTestHarness.CreateHousehold(alice, "Home");
        var office = await McpTestHarness.CreateHousehold(bob, "Office");
        await McpTestHarness.Join(bob, alice, office, "alice@gmail.com");
        await McpTestHarness.CreateHousehold(bob, "Bob only");
        var clientId = await OAuthTestKit.RegisterClient(harness);
        var (_, challenge) = OAuthTestKit.Pkce();
        var path = OAuthTestKit.ContextPath(OAuthTestKit.AuthorizeQuery(clientId, challenge));

        using var unauthenticated = await anonymous.GetAsync(path);
        Assert.Equal(HttpStatusCode.Unauthorized, unauthenticated.StatusCode);

        using var response = await alice.GetAsync(path);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        var context = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(["clientId", "clientName", "households", "redirectUri", "scopes", "state", "userId"],
            context.EnumerateObject().Select(property => property.Name).Order());
        Assert.Equal(clientId, context.GetProperty("clientId").GetString());
        var session = await alice.GetFromJsonAsync<JsonElement>("/api/auth/session");
        Assert.Equal(session.GetProperty("userId").GetString(), context.GetProperty("userId").GetString());
        Assert.Equal("Claude", context.GetProperty("clientName").GetString());
        Assert.Equal(OAuthTestKit.Redirect, context.GetProperty("redirectUri").GetString());
        Assert.Equal(["mcp"], OAuthRegistrationTests.Strings(context.GetProperty("scopes")));
        Assert.Equal("xyz-state", context.GetProperty("state").GetString());
        var households = context.GetProperty("households").EnumerateArray()
            .Select(h => (h.GetProperty("id").GetGuid(), h.GetProperty("name").GetString(), h.GetProperty("role").GetString()))
            .ToArray();
        Assert.Equal([(home, "Home", "owner"), (office, "Office", "member")], households);
    }

    [Fact]
    public async Task OptionalParametersDefaultAndLoopbackRedirectsAcceptAnyPort()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        using var anonymous = harness.Anonymous();
        var registered = await OAuthTestKit.Register(anonymous, new
        {
            redirect_uris = new[] { "http://127.0.0.1/callback", "http://localhost:9000/cb?app=1", "http://[::1]/cb",
                "https://claude.ai/callback" },
        });
        var clientId = registered.GetProperty("client_id").GetString()!;
        var (_, challenge) = OAuthTestKit.Pkce();

        foreach (var redirect in new[] { "http://127.0.0.1/callback", "http://127.0.0.1:51234/callback",
                     "http://localhost/cb?app=1", "http://localhost:1/cb?app=1", "http://[::1]:8080/cb",
                     "https://claude.ai/callback" })
        {
            var query = OAuthTestKit.AuthorizeQuery(clientId, challenge, redirect,
                ("scope", null), ("resource", null), ("state", null));
            var context = await browser.GetFromJsonAsync<JsonElement>(OAuthTestKit.ContextPath(query));
            Assert.Equal(redirect, context.GetProperty("redirectUri").GetString());
            Assert.Equal(JsonValueKind.Null, context.GetProperty("state").ValueKind);
        }

        foreach (var redirect in new[] { "http://127.0.0.1:5/callback/", "http://localhost:9000/cb?app=2",
                     "http://[::1]:8080/other", "https://claude.ai:8443/callback", "http://127.0.0.1:5/cb?app=1",
                     "https://localhost:5/callback", "HTTP://127.0.0.1:5/callback" })
            Assert.Equal("invalid_redirect_uri", (await ContextError(browser,
                OAuthTestKit.AuthorizeQuery(clientId, challenge, redirect))).GetProperty("error").GetString());

        foreach (var (scope, resource) in new[] { ("", "https://localhost/mcp/"), (" mcp ", "https://localhost/mcp") })
        {
            var query = OAuthTestKit.AuthorizeQuery(clientId, challenge, "http://127.0.0.1/callback",
                ("scope", scope), ("resource", resource));
            Assert.Equal(HttpStatusCode.OK, (await browser.GetAsync(OAuthTestKit.ContextPath(query))).StatusCode);
        }
    }

    [Fact]
    public async Task LoopbackPortsOutsideOneTo65535AreInvalidRedirectsThatNeverRedirect()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var anonymous = harness.Anonymous();
        var registered = await OAuthTestKit.Register(anonymous, new
        {
            redirect_uris = new[] { "http://127.0.0.1/callback", "http://localhost:8080/cb", "http://[::1]/cb" },
        });
        var clientId = registered.GetProperty("client_id").GetString()!;
        var (_, challenge) = OAuthTestKit.Pkce();

        foreach (var redirect in new[] { "http://127.0.0.1:65535/callback", "http://127.0.0.1:1/callback",
                     "http://localhost:65535/cb", "http://[::1]:65535/cb", "http://127.0.0.1:08080/callback" })
        {
            var query = OAuthTestKit.AuthorizeQuery(clientId, challenge, redirect);
            var context = await browser.GetFromJsonAsync<JsonElement>(OAuthTestKit.ContextPath(query));
            Assert.Equal(redirect, context.GetProperty("redirectUri").GetString());
        }

        foreach (var redirect in new[] { "http://127.0.0.1:65536/callback", "http://127.0.0.1:99999/callback",
                     "http://localhost:65536/cb", "http://[::1]:99999/cb", "http://127.0.0.1:0/callback",
                     "http://127.0.0.1:00000/callback", "http://127.0.0.1:-1/callback", "http://127.0.0.1:/callback",
                     "http://127.0.0.1:abc/callback", "http://127.0.0.1:123456/callback", "http://127.0.0.1:+80/callback" })
        {
            var query = OAuthTestKit.AuthorizeQuery(clientId, challenge, redirect);
            foreach (var client in new[] { anonymous, browser })
            {
                var body = await ContextError(client, query);
                Assert.Equal("invalid_redirect_uri", body.GetProperty("error").GetString());
                Assert.Equal(JsonValueKind.Null, body.GetProperty("redirectTo").ValueKind);
            }

            using var decision = await OAuthTestKit.Decide(browser, query, true, household);
            Assert.Equal(HttpStatusCode.BadRequest, decision.StatusCode);
            var rejected = await decision.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal("invalid_redirect_uri", rejected.GetProperty("error").GetString());
            Assert.Equal(JsonValueKind.Null, rejected.GetProperty("redirectTo").ValueKind);
        }
        Assert.Equal(0L, await harness.Scalar<long>("SELECT count(*) FROM oauth_authorization_codes"));
    }

    [Fact]
    public async Task LoopbackPortZeroIsRejectedEvenWhenANonCanonicalRegisteredUriMatchesExactly()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var anonymous = harness.Anonymous();
        // Registration parses with Uri, which normalizes scheme and host, so these all register as loopback URIs.
        string[] portZero = ["HTTP://LOCALHOST:0/cb", "http://LocalHost:0/cb", "Http://127.0.0.1:0/cb",
            "HTTP://[::1]:0/cb", "http://[0:0:0:0:0:0:0:1]:0/cb", "http://127.1:0/cb"];
        string[] validPort = ["HTTP://LOCALHOST:8080/cb", "HTTP://[::1]/cb", "https://LOCALHOST:0/cb"];
        var registered = await OAuthTestKit.Register(anonymous, new { redirect_uris = portZero.Concat(validPort) });
        var clientId = registered.GetProperty("client_id").GetString()!;
        var (_, challenge) = OAuthTestKit.Pkce();

        foreach (var redirect in validPort)
        {
            var query = OAuthTestKit.AuthorizeQuery(clientId, challenge, redirect);
            var context = await browser.GetFromJsonAsync<JsonElement>(OAuthTestKit.ContextPath(query));
            Assert.Equal(redirect, context.GetProperty("redirectUri").GetString());
        }

        foreach (var redirect in portZero)
        {
            var query = OAuthTestKit.AuthorizeQuery(clientId, challenge, redirect);
            var body = await ContextError(browser, query);
            Assert.Equal("invalid_redirect_uri", body.GetProperty("error").GetString());
            Assert.Equal(JsonValueKind.Null, body.GetProperty("redirectTo").ValueKind);

            using var decision = await OAuthTestKit.Decide(browser, query, true, household);
            Assert.Equal(HttpStatusCode.BadRequest, decision.StatusCode);
            var rejected = await decision.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal("invalid_redirect_uri", rejected.GetProperty("error").GetString());
            Assert.Equal(JsonValueKind.Null, rejected.GetProperty("redirectTo").ValueKind);
        }
        Assert.Equal(0L, await harness.Scalar<long>("SELECT count(*) FROM oauth_authorization_codes"));

        // Ports above 65535 cannot reach an exact match: Uri refuses them, so registration rejects them first.
        foreach (var redirect in new[] { "HTTP://LOCALHOST:123456/cb", "http://LocalHost:65536/cb", "HTTP://[::1]:99999/cb" })
        {
            using var response = await OAuthTestKit.RegisterRaw(anonymous, new { redirect_uris = new[] { redirect } });
            Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
            Assert.Equal("invalid_redirect_uri",
                (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString());
        }
    }

    [Fact]
    public async Task ApprovingIssuesAHashedSingleUseCodeForTheChosenHousehold()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var user = await McpTestHarness.UserId(browser);
        using var anonymous = harness.Anonymous();
        var clientId = (await OAuthTestKit.Register(anonymous, new { redirect_uris = new[] { "https://claude.ai/cb?app=1" } }))
            .GetProperty("client_id").GetString()!;
        var (_, challenge) = OAuthTestKit.Pkce();

        using var response = await OAuthTestKit.Decide(browser,
            OAuthTestKit.AuthorizeQuery(clientId, challenge, "https://claude.ai/cb?app=1"), true, household);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(["redirectTo"], body.EnumerateObject().Select(property => property.Name));
        var redirectTo = body.GetProperty("redirectTo").GetString()!;
        Assert.StartsWith("https://claude.ai/cb?app=1&code=fd_oac_", redirectTo);
        var query = OAuthTestKit.RedirectQuery(redirectTo);
        Assert.Equal(["app", "code", "state"], query.Keys.Order());
        Assert.Equal("xyz-state", query["state"]);
        var code = query["code"];
        Assert.Equal(7 + 43, code.Length);

        Assert.Equal(1L, await harness.Scalar<long>("""
            SELECT count(*) FROM oauth_authorization_codes
            WHERE code_hash = sha256(convert_to(@code, 'UTF8')) AND client_id = @client AND household_id = @household
                AND user_id = @user AND redirect_uri = 'https://claude.ai/cb?app=1' AND code_challenge = @challenge
                AND code_challenge_method = 'S256' AND scopes = 'mcp' AND resource = 'https://localhost/mcp'
                AND created_at = @now AND expires_at = @now + interval '5 minutes' AND used_at IS NULL
            """, ("code", code), ("client", clientId), ("household", household), ("user", user), ("challenge", challenge),
            ("now", McpTestHarness.Start)));
        Assert.Equal(0L, await harness.Scalar<long>(
            "SELECT count(*) FROM oauth_authorization_codes AS c WHERE strpos(row_to_json(c)::text, @code) > 0",
            ("code", code[7..])));

        var stateless = await OAuthTestKit.Code(browser, clientId, household, challenge, "https://claude.ai/cb?app=1",
            ("state", null), ("resource", null));
        Assert.Equal(1L, await harness.Scalar<long>(
            "SELECT count(*) FROM oauth_authorization_codes WHERE code_hash = sha256(convert_to(@code, 'UTF8')) AND resource IS NULL",
            ("code", stateless)));
    }

    [Fact]
    public async Task DenyingRedirectsWithAccessDeniedAndIssuesNothing()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var clientId = await OAuthTestKit.RegisterClient(harness);
        var (_, challenge) = OAuthTestKit.Pkce();

        using var response = await OAuthTestKit.Decide(browser, OAuthTestKit.AuthorizeQuery(clientId, challenge), false, null);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var redirectTo = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("redirectTo").GetString()!;
        Assert.Equal($"{OAuthTestKit.Redirect}?error=access_denied&state=xyz-state", redirectTo);
        Assert.Equal(0L, await harness.Scalar<long>("SELECT count(*) FROM oauth_authorization_codes"));
    }

    [Fact]
    public async Task ApprovalRequiresAMembershipInTheChosenHousehold()
    {
        await using var harness = await McpTestHarness.Create();
        using var alice = await harness.Browser("alice");
        using var bob = await harness.Browser("bob");
        var bobs = await McpTestHarness.CreateHousehold(bob, "Bob's");
        var clientId = await OAuthTestKit.RegisterClient(harness);
        var (_, challenge) = OAuthTestKit.Pkce();
        var query = OAuthTestKit.AuthorizeQuery(clientId, challenge);

        Assert.Equal(HttpStatusCode.Forbidden, (await OAuthTestKit.Decide(alice, query, true, bobs)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await OAuthTestKit.Decide(alice, query, true, Guid.NewGuid())).StatusCode);
        using var missing = await OAuthTestKit.Decide(alice, query, true, null);
        Assert.Equal(HttpStatusCode.BadRequest, missing.StatusCode);
        Assert.Equal("invalid_request", (await missing.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString());
        Assert.Equal(0L, await harness.Scalar<long>("SELECT count(*) FROM oauth_authorization_codes"));
    }

    [Fact]
    public async Task DecisionsRevalidateTheRequestAndNeedASameOriginSession()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        using var anonymous = harness.Anonymous();
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var clientId = await OAuthTestKit.RegisterClient(harness);
        var (_, challenge) = OAuthTestKit.Pkce();
        var query = OAuthTestKit.AuthorizeQuery(clientId, challenge);

        var userId = await McpTestHarness.UserId(browser);
        using var signedOut = await anonymous.PostAsJsonAsync("/api/oauth/authorize/decision", new { approved = true });
        Assert.Equal(HttpStatusCode.Unauthorized, signedOut.StatusCode);
        foreach (var site in new[] { "cross-site", "same-site", "none" })
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, "/api/oauth/authorize/decision")
            {
                Content = JsonContent.Create(OAuthTestKit.DecisionBody(query, true, household, userId)),
            };
            request.Headers.Add("Sec-Fetch-Site", site);
            Assert.Equal(HttpStatusCode.Unauthorized, (await browser.SendAsync(request)).StatusCode);
        }
        using var sameOrigin = new HttpRequestMessage(HttpMethod.Post, "/api/oauth/authorize/decision")
        {
            Content = JsonContent.Create(OAuthTestKit.DecisionBody(query, true, household, userId)),
        };
        sameOrigin.Headers.Add("Sec-Fetch-Site", "same-origin");
        Assert.Equal(HttpStatusCode.OK, (await browser.SendAsync(sameOrigin)).StatusCode);

        using var unknown = await OAuthTestKit.Decide(browser,
            OAuthTestKit.AuthorizeQuery(clientId, challenge, overrides: ("client_id", "nope")), false, null);
        Assert.Equal(HttpStatusCode.BadRequest, unknown.StatusCode);
        var unknownBody = await unknown.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("invalid_client", unknownBody.GetProperty("error").GetString());
        Assert.Equal(JsonValueKind.Null, unknownBody.GetProperty("redirectTo").ValueKind);

        using var plain = await OAuthTestKit.Decide(browser,
            OAuthTestKit.AuthorizeQuery(clientId, challenge, overrides: ("code_challenge_method", "plain")), true, household);
        Assert.Equal(HttpStatusCode.BadRequest, plain.StatusCode);
        var plainBody = await plain.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("invalid_request", plainBody.GetProperty("error").GetString());
        Assert.StartsWith(OAuthTestKit.Redirect + "?error=invalid_request", plainBody.GetProperty("redirectTo").GetString());

        using var malformed = new StringContent("{", Encoding.UTF8, "application/json");
        Assert.Equal(HttpStatusCode.BadRequest, (await browser.PostAsync("/api/oauth/authorize/decision", malformed)).StatusCode);
        Assert.Equal(1L, await harness.Scalar<long>("SELECT count(*) FROM oauth_authorization_codes"));
    }

    private static async Task<JsonElement> ContextError(HttpClient client, Dictionary<string, string?> query)
    {
        using var response = await client.GetAsync(OAuthTestKit.ContextPath(query));
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.False(string.IsNullOrEmpty(body.GetProperty("errorDescription").GetString()));
        return body;
    }
}
