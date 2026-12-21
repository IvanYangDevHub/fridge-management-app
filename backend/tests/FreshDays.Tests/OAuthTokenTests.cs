using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Xunit;

namespace FreshDays.Tests;

public class OAuthTokenTests
{
    [Fact]
    public async Task ExchangingACodeIssuesHashedAccessAndRefreshTokens()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var client = harness.Anonymous();
        var clientId = await OAuthTestKit.RegisterClient(harness);
        var (verifier, challenge) = OAuthTestKit.Pkce();
        var code = await OAuthTestKit.Code(browser, clientId, household, challenge);

        using var response = await OAuthTestKit.Token(client,
            [.. OAuthTestKit.CodeForm(clientId, code, verifier), ("resource", OAuthTestKit.Resource), ("scope", "mcp")]);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        Assert.Equal("no-cache", response.Headers.Pragma.ToString());
        var tokens = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(["access_token", "expires_in", "refresh_token", "scope", "token_type"],
            tokens.EnumerateObject().Select(property => property.Name).Order());
        var access = tokens.GetProperty("access_token").GetString()!;
        var refresh = tokens.GetProperty("refresh_token").GetString()!;
        Assert.StartsWith("fd_oat_", access);
        Assert.StartsWith("fd_ort_", refresh);
        Assert.Equal(50, access.Length);
        Assert.Equal(50, refresh.Length);
        Assert.Equal("Bearer", tokens.GetProperty("token_type").GetString());
        Assert.Equal(3600, tokens.GetProperty("expires_in").GetInt32());
        Assert.Equal("mcp", tokens.GetProperty("scope").GetString());

        var grant = await harness.Scalar<Guid>("SELECT grant_id FROM oauth_authorization_codes");
        Assert.Equal(1L, await harness.Scalar<long>("""
            SELECT count(*) FROM oauth_access_tokens
            WHERE token_hash = sha256(convert_to(@token, 'UTF8')) AND grant_id = @grant AND client_id = @client
                AND scopes = 'mcp' AND resource = 'https://localhost/mcp' AND created_at = @now
                AND expires_at = @now + interval '1 hour' AND last_used_at IS NULL AND revoked_at IS NULL
            """, ("token", access), ("grant", grant), ("client", clientId), ("now", McpTestHarness.Start)));
        Assert.Equal(1L, await harness.Scalar<long>("""
            SELECT count(*) FROM oauth_refresh_tokens
            WHERE token_hash = sha256(convert_to(@token, 'UTF8')) AND grant_id = @grant AND created_at = @now
                AND expires_at = @now + interval '30 days' AND rotated_at IS NULL AND revoked_at IS NULL
            """, ("token", refresh), ("grant", grant), ("now", McpTestHarness.Start)));
        Assert.Equal(1L, await harness.Scalar<long>(
            "SELECT count(*) FROM oauth_authorization_codes WHERE used_at = @now", ("now", McpTestHarness.Start)));
        Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, access));
    }

    [Fact]
    public async Task TheTokenEndpointRejectsMalformedRequests()
    {
        await using var harness = await McpTestHarness.Create();
        using var client = harness.Anonymous();
        var clientId = await OAuthTestKit.RegisterClient(harness);

        using var json = await client.PostAsJsonAsync("/oauth/token", new { grant_type = "refresh_token" });
        Assert.Equal(HttpStatusCode.BadRequest, json.StatusCode);
        Assert.Equal("no-store", json.Headers.CacheControl?.ToString());
        Assert.Equal("invalid_request", (await json.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString());

        Assert.Equal("invalid_request", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest, ("client_id", clientId)));
        Assert.Equal("invalid_request", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            ("grant_type", ""), ("client_id", clientId)));
        Assert.Equal("unsupported_grant_type", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            ("grant_type", "client_credentials"), ("client_id", clientId)));
        Assert.Equal("invalid_request", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            ("grant_type", "refresh_token"), ("grant_type", "refresh_token"), ("client_id", clientId)));
        Assert.Equal("invalid_request", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            ("grant_type", "refresh_token"), ("client_id", clientId)));
        Assert.Equal("invalid_scope", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            [.. OAuthTestKit.RefreshForm(clientId, "fd_ort_x"), ("scope", "admin")]));
        Assert.Equal("invalid_target", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            [.. OAuthTestKit.RefreshForm(clientId, "fd_ort_x"), ("resource", "https://evil.example/mcp")]));
        Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            OAuthTestKit.RefreshForm(clientId, "fd_ort_unknown")));

        var (verifier, _) = OAuthTestKit.Pkce();
        foreach (var missing in new[] { "code", "code_verifier", "redirect_uri" })
            Assert.Equal("invalid_request", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
                OAuthTestKit.CodeForm(clientId, "fd_oac_x", verifier).Where(pair => pair.Item1 != missing).ToArray()));
        foreach (var bad in new[] { verifier[..42], verifier + "=", new string('a', 129) })
            Assert.Equal("invalid_request", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
                OAuthTestKit.CodeForm(clientId, "fd_oac_x", bad)));
        Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            OAuthTestKit.CodeForm(clientId, "fd_oac_unknown", verifier)));
    }

    [Fact]
    public async Task ClientsMustAuthenticateWithTheirRegisteredMethod()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var client = harness.Anonymous();
        var publicClient = await OAuthTestKit.RegisterClient(harness);
        var confidential = await OAuthTestKit.Register(client, new
        {
            redirect_uris = new[] { OAuthTestKit.Redirect }, token_endpoint_auth_method = "client_secret_post",
        });
        var confidentialId = confidential.GetProperty("client_id").GetString()!;
        var secret = confidential.GetProperty("client_secret").GetString()!;

        foreach (var form in new[]
                 {
                     new[] { ("grant_type", "refresh_token"), ("refresh_token", "fd_ort_x") },
                     [("grant_type", "refresh_token"), ("client_id", "unknown"), ("refresh_token", "fd_ort_x")],
                     [.. OAuthTestKit.RefreshForm(publicClient, "fd_ort_x"), ("client_secret", "anything")],
                     OAuthTestKit.RefreshForm(confidentialId, "fd_ort_x"),
                     [.. OAuthTestKit.RefreshForm(confidentialId, "fd_ort_x"), ("client_secret", secret[..^1] + "x")],
                     [.. OAuthTestKit.RefreshForm(confidentialId, "fd_ort_x"), ("client_secret", "")],
                 })
            Assert.Equal("invalid_client", await OAuthTestKit.TokenError(client, HttpStatusCode.Unauthorized, form));

        var (verifier, challenge) = OAuthTestKit.Pkce();
        var code = await OAuthTestKit.Code(browser, confidentialId, household, challenge);
        var tokens = await OAuthTestKit.TokenOk(client,
            [.. OAuthTestKit.CodeForm(confidentialId, code, verifier), ("client_secret", secret)]);
        var refreshed = await OAuthTestKit.TokenOk(client,
            [.. OAuthTestKit.RefreshForm(confidentialId, tokens.GetProperty("refresh_token").GetString()!), ("client_secret", secret)]);
        Assert.StartsWith("fd_oat_", refreshed.GetProperty("access_token").GetString());
    }

    [Fact]
    public async Task CodesAreBoundToTheirClientRedirectAndVerifierAndAnyAttemptConsumesThem()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var client = harness.Anonymous();
        var clientId = await OAuthTestKit.RegisterClient(harness, "http://127.0.0.1/callback");
        var otherClient = await OAuthTestKit.RegisterClient(harness, "http://127.0.0.1/callback");
        const string redirect = "http://127.0.0.1:43210/callback";

        foreach (var attack in new Func<string, string, (string, string)[]>[]
                 {
                     (code, verifier) => OAuthTestKit.CodeForm(clientId, code, OAuthTestKit.Pkce().Verifier, redirect),
                     (code, verifier) => OAuthTestKit.CodeForm(clientId, code, verifier, "http://127.0.0.1:1/callback"),
                     (code, verifier) => OAuthTestKit.CodeForm(otherClient, code, verifier, redirect),
                 })
        {
            var (verifier, challenge) = OAuthTestKit.Pkce();
            var code = await OAuthTestKit.Code(browser, clientId, household, challenge, redirect);
            Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest, attack(code, verifier)));
            Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
                OAuthTestKit.CodeForm(clientId, code, verifier, redirect)));
        }
        Assert.Equal(0L, await harness.Scalar<long>("SELECT count(*) FROM oauth_access_tokens"));

        var (goodVerifier, goodChallenge) = OAuthTestKit.Pkce();
        var good = await OAuthTestKit.Code(browser, clientId, household, goodChallenge, redirect);
        Assert.Equal("invalid_target", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            [.. OAuthTestKit.CodeForm(clientId, good, goodVerifier, redirect), ("resource", "https://localhost/other")]));
        await OAuthTestKit.TokenOk(client,
            [.. OAuthTestKit.CodeForm(clientId, good, goodVerifier, redirect), ("resource", "https://localhost/mcp/")]);
    }

    [Fact]
    public async Task CodesExpireAfterFiveMinutes()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var client = harness.Anonymous();
        var clientId = await OAuthTestKit.RegisterClient(harness);
        var (verifier, challenge) = OAuthTestKit.Pkce();
        var expiring = await OAuthTestKit.Code(browser, clientId, household, challenge);
        var fresh = await OAuthTestKit.Code(browser, clientId, household, challenge);

        harness.Clock.Now = McpTestHarness.Start.AddMinutes(5);
        Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            OAuthTestKit.CodeForm(clientId, expiring, verifier)));
        harness.Clock.Now = McpTestHarness.Start.AddMinutes(5).AddTicks(-10);
        await OAuthTestKit.TokenOk(client, OAuthTestKit.CodeForm(clientId, fresh, verifier));
    }

    [Fact]
    public async Task ReplayingAUsedCodeRevokesEverythingIssuedFromIt()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var client = harness.Anonymous();
        var clientId = await OAuthTestKit.RegisterClient(harness);
        var (verifier, challenge) = OAuthTestKit.Pkce();
        var code = await OAuthTestKit.Code(browser, clientId, household, challenge);
        var first = await OAuthTestKit.TokenOk(client, OAuthTestKit.CodeForm(clientId, code, verifier));
        var tokens = new OAuthTokens(clientId, first.GetProperty("access_token").GetString()!,
            first.GetProperty("refresh_token").GetString()!);
        var rotated = await OAuthTestKit.Refresh(harness, tokens);
        var other = await OAuthTestKit.Authorize(harness, browser, household, clientId);

        Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            OAuthTestKit.CodeForm(clientId, code, verifier)));

        Assert.Equal(HttpStatusCode.Unauthorized, await OAuthTestKit.McpStatus(harness, tokens.AccessToken));
        Assert.Equal(HttpStatusCode.Unauthorized, await OAuthTestKit.McpStatus(harness, rotated.AccessToken));
        Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            OAuthTestKit.RefreshForm(clientId, rotated.RefreshToken)));
        Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, other.AccessToken));
        await OAuthTestKit.Refresh(harness, other);
    }

    [Fact]
    public async Task ConcurrentRedemptionsOfOneCodeSucceedAtMostOnce()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var clientId = await OAuthTestKit.RegisterClient(harness);
        var (verifier, challenge) = OAuthTestKit.Pkce();
        var code = await OAuthTestKit.Code(browser, clientId, household, challenge);

        var statuses = await Task.WhenAll(Enumerable.Range(0, 6).Select(async _ =>
        {
            using var client = harness.Anonymous();
            using var response = await OAuthTestKit.Token(client, OAuthTestKit.CodeForm(clientId, code, verifier));
            return response.StatusCode;
        }));

        Assert.Equal(1, statuses.Count(status => status == HttpStatusCode.OK));
        Assert.Equal(5, statuses.Count(status => status == HttpStatusCode.BadRequest));
        Assert.Equal(1L, await harness.Scalar<long>("SELECT count(*) FROM oauth_refresh_tokens"));
    }

    [Fact]
    public async Task AccessTokensExpireAfterOneHour()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var tokens = await OAuthTestKit.Authorize(harness, browser, household);

        harness.Clock.Now = McpTestHarness.Start.AddMinutes(59);
        Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, tokens.AccessToken));
        harness.Clock.Now = McpTestHarness.Start.AddHours(1);
        Assert.Equal(HttpStatusCode.Unauthorized, await OAuthTestKit.McpStatus(harness, tokens.AccessToken));

        var refreshed = await OAuthTestKit.Refresh(harness, tokens);
        Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, refreshed.AccessToken));
    }

    [Fact]
    public async Task RefreshingRotatesTokensAndReplayRevokesTheWholeFamily()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var client = harness.Anonymous();
        var first = await OAuthTestKit.Authorize(harness, browser, household);
        var sibling = await OAuthTestKit.Authorize(harness, browser, household, first.ClientId);

        harness.Clock.Now = McpTestHarness.Start.AddMinutes(10);
        var second = await OAuthTestKit.Refresh(harness, first);
        Assert.NotEqual(first.AccessToken, second.AccessToken);
        Assert.NotEqual(first.RefreshToken, second.RefreshToken);
        Assert.Equal(1L, await harness.Scalar<long>("""
            SELECT count(*) FROM oauth_refresh_tokens WHERE token_hash = sha256(convert_to(@token, 'UTF8'))
                AND rotated_at = @now AND last_used_at = @now AND revoked_at IS NULL
            """, ("token", first.RefreshToken), ("now", harness.Clock.Now)));
        Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, first.AccessToken));
        Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, second.AccessToken));
        var third = await OAuthTestKit.Refresh(harness, second);

        Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            OAuthTestKit.RefreshForm(first.ClientId, first.RefreshToken)));

        foreach (var token in new[] { first.AccessToken, second.AccessToken, third.AccessToken })
            Assert.Equal(HttpStatusCode.Unauthorized, await OAuthTestKit.McpStatus(harness, token));
        foreach (var token in new[] { second.RefreshToken, third.RefreshToken })
            Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
                OAuthTestKit.RefreshForm(first.ClientId, token)));
        Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, sibling.AccessToken));
        await OAuthTestKit.Refresh(harness, sibling);
    }

    [Fact]
    public async Task RefreshTokensAreBoundToTheirClientAndExpireAfterThirtyDaysWithoutUse()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var client = harness.Anonymous();
        var otherClient = await OAuthTestKit.RegisterClient(harness);
        var tokens = await OAuthTestKit.Authorize(harness, browser, household);

        Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            OAuthTestKit.RefreshForm(otherClient, tokens.RefreshToken)));

        harness.Clock.Now = McpTestHarness.Start.AddDays(29);
        tokens = await OAuthTestKit.Refresh(harness, tokens);
        harness.Clock.Now = McpTestHarness.Start.AddDays(58);
        tokens = await OAuthTestKit.Refresh(harness, tokens);
        harness.Clock.Now = McpTestHarness.Start.AddDays(88);
        Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            OAuthTestKit.RefreshForm(tokens.ClientId, tokens.RefreshToken)));
        Assert.Equal(0L, await harness.Scalar<long>("SELECT count(*) FROM oauth_refresh_tokens WHERE revoked_at IS NOT NULL"));
    }

    [Fact]
    public async Task ConcurrentRefreshesWithOneTokenSucceedAtMostOnce()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var tokens = await OAuthTestKit.Authorize(harness, browser, household);

        var statuses = await Task.WhenAll(Enumerable.Range(0, 6).Select(async _ =>
        {
            using var client = harness.Anonymous();
            using var response = await OAuthTestKit.Token(client, OAuthTestKit.RefreshForm(tokens.ClientId, tokens.RefreshToken));
            return response.StatusCode;
        }));

        Assert.Equal(1, statuses.Count(status => status == HttpStatusCode.OK));
        Assert.Equal(1L, await harness.Scalar<long>("SELECT count(*) FROM oauth_refresh_tokens WHERE rotated_at IS NOT NULL"));
    }

    [Fact]
    public async Task RevocationRevokesTheWholeGrantFamilyAndIgnoresUnknownTokens()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var client = harness.Anonymous();
        var byAccess = await OAuthTestKit.Authorize(harness, browser, household);
        var byRefresh = await OAuthTestKit.Authorize(harness, browser, household, byAccess.ClientId);
        var untouched = await OAuthTestKit.Authorize(harness, browser, household, byAccess.ClientId);

        foreach (var (token, family) in new[] { (byAccess.AccessToken, byAccess), (byRefresh.RefreshToken, byRefresh) })
        {
            using var response = await Revoke(client, ("token", token), ("token_type_hint", "access_token"));
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
            Assert.Equal(HttpStatusCode.Unauthorized, await OAuthTestKit.McpStatus(harness, family.AccessToken));
            Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
                OAuthTestKit.RefreshForm(family.ClientId, family.RefreshToken)));
        }

        Assert.Equal(HttpStatusCode.OK, (await Revoke(client, ("token", "fd_oat_unknown"))).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await Revoke(client, ("token", byAccess.AccessToken))).StatusCode);
        Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, untouched.AccessToken));

        using var missing = await Revoke(client, ("token_type_hint", "access_token"));
        Assert.Equal(HttpStatusCode.BadRequest, missing.StatusCode);
        Assert.Equal("invalid_request", (await missing.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString());
        using var json = new StringContent($$"""{"token":"{{untouched.AccessToken}}"}""", Encoding.UTF8, "application/json");
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsync("/oauth/revoke", json)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, untouched.AccessToken));
    }

    private static async Task<HttpResponseMessage> Revoke(HttpClient client, params (string Name, string Value)[] form)
    {
        using var content = new FormUrlEncodedContent(form.Select(pair => new KeyValuePair<string, string>(pair.Name, pair.Value)));
        return await client.PostAsync("/oauth/revoke", content);
    }
}
