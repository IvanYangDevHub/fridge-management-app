using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Xunit;

namespace FreshDays.Tests;

/// <summary>
/// The MCP resource stored on a code or token must be the one the current request reaches. A request through another
/// origin (here: the proxy reporting http instead of https) names a different resource.
/// </summary>
public class OAuthResourceTests
{
    private const string OtherOrigin = "http";

    [Fact]
    public async Task ExchangingACodeBoundToAnotherResourceIsRejectedWithoutConsumingIt()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var clientId = await OAuthTestKit.RegisterClient(harness);
        var (verifier, challenge) = OAuthTestKit.Pkce();
        var code = await OAuthTestKit.Code(browser, clientId, household, challenge);
        using var elsewhere = Through(harness, OtherOrigin);

        Assert.Equal("invalid_target", await OAuthTestKit.TokenError(elsewhere, HttpStatusCode.BadRequest,
            OAuthTestKit.CodeForm(clientId, code, verifier)));
        Assert.Equal("invalid_target", await OAuthTestKit.TokenError(elsewhere, HttpStatusCode.BadRequest,
            [.. OAuthTestKit.CodeForm(clientId, code, verifier), ("resource", "http://localhost/mcp")]));

        Assert.Equal(1L, await harness.Scalar<long>("SELECT count(*) FROM oauth_authorization_codes WHERE used_at IS NULL"));
        Assert.Equal(0L, await harness.Scalar<long>("SELECT count(*) FROM oauth_access_tokens"));
        Assert.Equal(0L, await harness.Scalar<long>("SELECT count(*) FROM oauth_refresh_tokens"));

        using var client = harness.Anonymous();
        var tokens = await OAuthTestKit.TokenOk(client, OAuthTestKit.CodeForm(clientId, code, verifier));
        Assert.Equal(HttpStatusCode.OK,
            await OAuthTestKit.McpStatus(harness, tokens.GetProperty("access_token").GetString()!));
    }

    [Fact]
    public async Task RefreshingATokenBoundToAnotherResourceNeitherRotatesNorIssues()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var tokens = await OAuthTestKit.Authorize(harness, browser, household);
        using var elsewhere = Through(harness, OtherOrigin);

        Assert.Equal("invalid_target", await OAuthTestKit.TokenError(elsewhere, HttpStatusCode.BadRequest,
            OAuthTestKit.RefreshForm(tokens.ClientId, tokens.RefreshToken)));

        Assert.Equal(1L, await harness.Scalar<long>("""
            SELECT count(*) FROM oauth_refresh_tokens
            WHERE rotated_at IS NULL AND revoked_at IS NULL AND last_used_at IS NULL
            """));
        Assert.Equal(1L, await harness.Scalar<long>("SELECT count(*) FROM oauth_access_tokens WHERE revoked_at IS NULL"));
        var refreshed = await OAuthTestKit.Refresh(harness, tokens);
        Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, refreshed.AccessToken));
    }

    [Fact]
    public async Task McpRejectsAnAccessTokenBoundToAnotherResourceWithoutRecordingTheUse()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var tokens = await OAuthTestKit.Authorize(harness, browser, household);
        using var elsewhere = Through(harness, OtherOrigin);
        elsewhere.DefaultRequestHeaders.Authorization = new("Bearer", tokens.AccessToken);

        using var rejected = await harness.Post(elsewhere, "tools/list");
        Assert.Equal(HttpStatusCode.Unauthorized, rejected.StatusCode);
        Assert.Equal("Bearer realm=\"FreshDays MCP\", resource_metadata=\"http://localhost/.well-known/oauth-protected-resource\"",
            rejected.Headers.WwwAuthenticate.ToString());
        Assert.Equal(0L, await harness.Scalar<long>("SELECT count(*) FROM oauth_access_tokens WHERE last_used_at IS NOT NULL"));

        Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, tokens.AccessToken));
    }

    [Fact]
    public async Task CredentialsStoredWithoutAResourceKeepWorkingFromAnyOrigin()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var clientId = await OAuthTestKit.RegisterClient(harness);
        var (verifier, challenge) = OAuthTestKit.Pkce();
        var code = await OAuthTestKit.Code(browser, clientId, household, challenge, overrides: ("resource", null));
        Assert.Equal(1L, await harness.Scalar<long>("SELECT count(*) FROM oauth_authorization_codes WHERE resource IS NULL"));
        using var elsewhere = Through(harness, OtherOrigin);

        var issued = await OAuthTestKit.TokenOk(elsewhere, OAuthTestKit.CodeForm(clientId, code, verifier));
        var tokens = new OAuthTokens(clientId, issued.GetProperty("access_token").GetString()!,
            issued.GetProperty("refresh_token").GetString()!);
        Assert.Equal(0L, await harness.Scalar<long>("SELECT count(*) FROM oauth_refresh_tokens WHERE resource IS NOT NULL"));
        var refreshed = await OAuthTestKit.TokenOk(elsewhere, OAuthTestKit.RefreshForm(clientId, tokens.RefreshToken));
        elsewhere.DefaultRequestHeaders.Authorization = new("Bearer", refreshed.GetProperty("access_token").GetString());
        Assert.Equal(10, (await harness.Rpc(elsewhere, "tools/list")).GetProperty("tools").GetArrayLength());
        Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, tokens.AccessToken));
    }

    [Fact]
    public async Task MatchingResourcesPassWhetherTheRequestNamesThemOrNot()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var client = harness.Anonymous();
        var clientId = await OAuthTestKit.RegisterClient(harness);
        var (verifier, challenge) = OAuthTestKit.Pkce();
        var code = await OAuthTestKit.Code(browser, clientId, household, challenge);

        var issued = await OAuthTestKit.TokenOk(client,
            [.. OAuthTestKit.CodeForm(clientId, code, verifier), ("resource", OAuthTestKit.Resource + "/")]);
        var refreshed = await OAuthTestKit.TokenOk(client,
            [.. OAuthTestKit.RefreshForm(clientId, issued.GetProperty("refresh_token").GetString()!), ("resource", OAuthTestKit.Resource)]);
        await OAuthTestKit.TokenOk(client, OAuthTestKit.RefreshForm(clientId, refreshed.GetProperty("refresh_token").GetString()!));
        Assert.Equal(HttpStatusCode.OK,
            await OAuthTestKit.McpStatus(harness, refreshed.GetProperty("access_token").GetString()!));
    }

    [Fact]
    public async Task ReplayingAUsedCodeFromAnotherResourceStillRevokesTheFamily()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var client = harness.Anonymous();
        var clientId = await OAuthTestKit.RegisterClient(harness);
        var (verifier, challenge) = OAuthTestKit.Pkce();
        var code = await OAuthTestKit.Code(browser, clientId, household, challenge);
        var issued = await OAuthTestKit.TokenOk(client, OAuthTestKit.CodeForm(clientId, code, verifier));
        using var elsewhere = Through(harness, OtherOrigin);

        Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(elsewhere, HttpStatusCode.BadRequest,
            OAuthTestKit.CodeForm(clientId, code, verifier)));

        Assert.Equal(HttpStatusCode.Unauthorized,
            await OAuthTestKit.McpStatus(harness, issued.GetProperty("access_token").GetString()!));
        Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            OAuthTestKit.RefreshForm(clientId, issued.GetProperty("refresh_token").GetString()!)));
    }

    [Fact]
    public async Task ReplayingARotatedRefreshTokenFromAnotherResourceStillRevokesTheFamily()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var first = await OAuthTestKit.Authorize(harness, browser, household);
        var second = await OAuthTestKit.Refresh(harness, first);
        using var elsewhere = Through(harness, OtherOrigin);

        Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(elsewhere, HttpStatusCode.BadRequest,
            OAuthTestKit.RefreshForm(first.ClientId, first.RefreshToken)));

        Assert.Equal(HttpStatusCode.Unauthorized, await OAuthTestKit.McpStatus(harness, second.AccessToken));
        using var client = harness.Anonymous();
        Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
            OAuthTestKit.RefreshForm(first.ClientId, second.RefreshToken)));
    }

    [Fact]
    public async Task PersonalApiTokensAreNotBoundToAResource()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var token = (await McpTestHarness.CreateToken(browser, household)).GetProperty("token").GetString();
        using var elsewhere = Through(harness, OtherOrigin);
        elsewhere.DefaultRequestHeaders.Authorization = new("Bearer", token);

        Assert.Equal(10, (await harness.Rpc(elsewhere, "tools/list")).GetProperty("tools").GetArrayLength());
        Assert.Equal(1L, await harness.Scalar<long>("SELECT count(*) FROM mcp_api_tokens WHERE last_used_at IS NOT NULL"));
    }

    private static HttpClient Through(McpTestHarness harness, string forwardedProto)
    {
        var client = harness.Anonymous();
        client.DefaultRequestHeaders.Add("X-Forwarded-Proto", forwardedProto);
        return client;
    }
}
