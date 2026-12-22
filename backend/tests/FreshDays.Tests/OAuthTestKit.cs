using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.WebUtilities;
using Xunit;

namespace FreshDays.Tests;

internal sealed record OAuthTokens(string ClientId, string AccessToken, string RefreshToken);

/// <summary>Drives the OAuth flow the way an MCP client and the SPA consent page do.</summary>
internal static class OAuthTestKit
{
    public const string Redirect = "http://127.0.0.1:33418/callback";
    public const string Resource = "https://localhost/mcp";

    public static async Task<HttpResponseMessage> RegisterRaw(HttpClient client, object metadata) =>
        await client.PostAsJsonAsync("/oauth/register", metadata);

    public static async Task<JsonElement> Register(HttpClient client, object metadata)
    {
        using var response = await RegisterRaw(client, metadata);
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    public static async Task<string> RegisterClient(McpTestHarness harness, string redirect = Redirect)
    {
        using var client = harness.Anonymous();
        return (await Register(client, new { redirect_uris = new[] { redirect }, client_name = "Claude" }))
            .GetProperty("client_id").GetString()!;
    }

    public static (string Verifier, string Challenge) Pkce()
    {
        var verifier = WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(32));
        return (verifier, Challenge(verifier));
    }

    public static string Challenge(string verifier) =>
        WebEncoders.Base64UrlEncode(SHA256.HashData(Encoding.ASCII.GetBytes(verifier)));

    /// <summary>A valid authorization request; individual parameters can be overridden or removed (null).</summary>
    public static Dictionary<string, string?> AuthorizeQuery(string clientId, string challenge, string redirect = Redirect,
        params (string Name, string? Value)[] overrides)
    {
        var query = new Dictionary<string, string?>
        {
            ["client_id"] = clientId,
            ["redirect_uri"] = redirect,
            ["response_type"] = "code",
            ["code_challenge"] = challenge,
            ["code_challenge_method"] = "S256",
            ["scope"] = "mcp",
            ["resource"] = Resource,
            ["state"] = "xyz-state",
        };
        foreach (var (name, value) in overrides)
            query[name] = value;
        return query;
    }

    public static string ContextPath(Dictionary<string, string?> query) =>
        QueryHelpers.AddQueryString("/api/oauth/authorize/context", query.Where(pair => pair.Value is not null));

    public static object DecisionBody(Dictionary<string, string?> query, bool approved, Guid? householdId, Guid expectedUserId) => new
    {
        expectedUserId,
        approved,
        householdId,
        clientId = query["client_id"],
        redirectUri = query["redirect_uri"],
        state = query["state"],
        codeChallenge = query["code_challenge"],
        codeChallengeMethod = query["code_challenge_method"],
        scope = query["scope"],
        resource = query["resource"],
    };

    public static async Task<HttpResponseMessage> Decide(HttpClient browser, Dictionary<string, string?> query, bool approved,
        Guid? householdId) =>
        await browser.PostAsJsonAsync("/api/oauth/authorize/decision",
            DecisionBody(query, approved, householdId, await McpTestHarness.UserId(browser)));

    public static Dictionary<string, string> RedirectQuery(string redirectTo) =>
        QueryHelpers.ParseQuery(new Uri(redirectTo).Query).ToDictionary(pair => pair.Key, pair => pair.Value.ToString());

    /// <summary>Approves the request on the consent page and returns the authorization code.</summary>
    public static async Task<string> Code(HttpClient browser, string clientId, Guid household, string challenge,
        string redirect = Redirect, params (string Name, string? Value)[] overrides)
    {
        using var response = await Decide(browser, AuthorizeQuery(clientId, challenge, redirect, overrides), true, household);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var redirectTo = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("redirectTo").GetString()!;
        return RedirectQuery(redirectTo)["code"];
    }

    public static async Task<HttpResponseMessage> Token(HttpClient client, params (string Name, string Value)[] form)
    {
        using var content = new FormUrlEncodedContent(form.Select(pair => new KeyValuePair<string, string>(pair.Name, pair.Value)));
        return await client.PostAsync("/oauth/token", content);
    }

    public static async Task<JsonElement> TokenOk(HttpClient client, params (string Name, string Value)[] form)
    {
        using var response = await Token(client, form);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    public static async Task<string> TokenError(HttpClient client, HttpStatusCode status,
        params (string Name, string Value)[] form)
    {
        using var response = await Token(client, form);
        Assert.Equal(status, response.StatusCode);
        return (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString()!;
    }

    public static (string, string)[] CodeForm(string clientId, string code, string verifier, string redirect = Redirect) =>
        [("grant_type", "authorization_code"), ("client_id", clientId), ("code", code), ("code_verifier", verifier),
         ("redirect_uri", redirect)];

    public static (string, string)[] RefreshForm(string clientId, string refreshToken) =>
        [("grant_type", "refresh_token"), ("client_id", clientId), ("refresh_token", refreshToken)];

    /// <summary>Registers a client, approves it for the household and exchanges the code for tokens.</summary>
    public static async Task<OAuthTokens> Authorize(McpTestHarness harness, HttpClient browser, Guid household,
        string? clientId = null)
    {
        clientId ??= await RegisterClient(harness);
        var (verifier, challenge) = Pkce();
        var code = await Code(browser, clientId, household, challenge);
        using var client = harness.Anonymous();
        var tokens = await TokenOk(client, CodeForm(clientId, code, verifier));
        return new OAuthTokens(clientId, tokens.GetProperty("access_token").GetString()!,
            tokens.GetProperty("refresh_token").GetString()!);
    }

    public static async Task<OAuthTokens> Refresh(McpTestHarness harness, OAuthTokens tokens)
    {
        using var client = harness.Anonymous();
        var refreshed = await TokenOk(client, RefreshForm(tokens.ClientId, tokens.RefreshToken));
        return tokens with
        {
            AccessToken = refreshed.GetProperty("access_token").GetString()!,
            RefreshToken = refreshed.GetProperty("refresh_token").GetString()!,
        };
    }

    public static async Task<HttpStatusCode> McpStatus(McpTestHarness harness, string token)
    {
        using var agent = harness.Agent(token);
        using var response = await harness.Post(agent, "tools/list");
        return response.StatusCode;
    }

    public static string Grants(Guid household) => $"/api/households/{household}/oauth-grants";
}
