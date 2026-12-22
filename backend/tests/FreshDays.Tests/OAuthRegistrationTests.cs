using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Metadata;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace FreshDays.Tests;

public class OAuthRegistrationTests
{
    [Theory]
    [InlineData("/.well-known/oauth-protected-resource")]
    [InlineData("/.well-known/oauth-protected-resource/mcp")]
    public async Task ProtectedResourceMetadataPointsAtTheAuthorizationServer(string path)
    {
        await using var harness = await McpTestHarness.Create();
        using var client = harness.Anonymous();

        var metadata = await client.GetFromJsonAsync<JsonElement>(path);

        Assert.Equal("https://localhost/mcp", metadata.GetProperty("resource").GetString());
        Assert.Equal(["https://localhost"], Strings(metadata.GetProperty("authorization_servers")));
        Assert.Equal(["mcp"], Strings(metadata.GetProperty("scopes_supported")));
        Assert.Equal(["header"], Strings(metadata.GetProperty("bearer_methods_supported")));
    }

    [Fact]
    public async Task AuthorizationServerMetadataDescribesEveryEndpoint()
    {
        await using var harness = await McpTestHarness.Create();
        using var client = harness.Anonymous();

        var metadata = await client.GetFromJsonAsync<JsonElement>("/.well-known/oauth-authorization-server");

        Assert.Equal("https://localhost", metadata.GetProperty("issuer").GetString());
        Assert.Equal("https://localhost/oauth/authorize", metadata.GetProperty("authorization_endpoint").GetString());
        Assert.Equal("https://localhost/oauth/token", metadata.GetProperty("token_endpoint").GetString());
        Assert.Equal("https://localhost/oauth/register", metadata.GetProperty("registration_endpoint").GetString());
        Assert.Equal("https://localhost/oauth/revoke", metadata.GetProperty("revocation_endpoint").GetString());
        Assert.Equal(["code"], Strings(metadata.GetProperty("response_types_supported")));
        Assert.Equal(["authorization_code", "refresh_token"], Strings(metadata.GetProperty("grant_types_supported")));
        Assert.Equal(["S256"], Strings(metadata.GetProperty("code_challenge_methods_supported")));
        Assert.Equal(["none", "client_secret_post"], Strings(metadata.GetProperty("token_endpoint_auth_methods_supported")));
        Assert.Equal(["none", "client_secret_post"], Strings(metadata.GetProperty("revocation_endpoint_auth_methods_supported")));
        Assert.Equal(["mcp"], Strings(metadata.GetProperty("scopes_supported")));
    }

    [Theory]
    [InlineData("http://localhost", null, "http://localhost")]
    [InlineData("http://localhost", "https", "https://localhost")]
    [InlineData("https://localhost", "http", "http://localhost")]
    [InlineData("http://localhost", "https, http", "https://localhost")]
    [InlineData("https://localhost", "ftp", "https://localhost")]
    [InlineData("http://localhost", "HTTPS", "http://localhost")]
    public async Task TheOriginComesFromTheForwardedProtoAndTheOriginalHost(string baseAddress, string? proto, string origin)
    {
        await using var harness = await McpTestHarness.Create();
        using var client = harness.Factory.CreateClient(new() { BaseAddress = new(baseAddress) });
        using var request = new HttpRequestMessage(HttpMethod.Get, "/.well-known/oauth-authorization-server");
        if (proto is not null)
            request.Headers.Add("X-Forwarded-Proto", proto);
        request.Headers.Host = "fresh.example:8443";

        using var response = await client.SendAsync(request);
        var metadata = await response.Content.ReadFromJsonAsync<JsonElement>();

        var expected = origin.Replace("localhost", "fresh.example:8443");
        Assert.Equal(expected, metadata.GetProperty("issuer").GetString());
        Assert.Equal($"{expected}/oauth/token", metadata.GetProperty("token_endpoint").GetString());
    }

    [Fact]
    public async Task OAuthRoutesAreAbsentInPhaseOne()
    {
        await using var database = new PostgresTestDatabase();
        await database.Initialize();
        await using var factory = database.CreateFactory();
        using var client = factory.CreateClient(new() { BaseAddress = new("https://localhost") });

        foreach (var path in new[] { "/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server",
                     "/api/oauth/authorize/context" })
            Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync(path)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await client.PostAsync("/oauth/register", null)).StatusCode);
    }

    [Fact]
    public async Task PublicClientsRegisterWithLoopbackAndHttpsRedirects()
    {
        await using var harness = await McpTestHarness.Create();
        using var client = harness.Anonymous();
        string[] uris = ["http://127.0.0.1:33418/callback", "http://localhost/cb?app=1", "http://[::1]:8080/cb",
            "https://claude.ai/api/mcp/auth_callback", OAuthTestKit.Redirect + "?foo=1&bar=2",
            OAuthTestKit.Redirect + "?code_challenge=x", OAuthTestKit.Redirect + "?Code=1"];

        using var response = await OAuthTestKit.RegisterRaw(client, new
        {
            redirect_uris = uris, client_name = "  Claude  ", grant_types = new[] { "authorization_code" },
            response_types = new[] { "code" }, logo_uri = "https://claude.ai/logo.png",
        });

        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        Assert.Equal("no-cache", response.Headers.Pragma.ToString());
        var registered = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(["client_id", "client_id_issued_at", "client_name", "grant_types", "redirect_uris", "response_types",
            "token_endpoint_auth_method"], registered.EnumerateObject().Select(property => property.Name).Order());
        var clientId = registered.GetProperty("client_id").GetString()!;
        Assert.Equal(22, clientId.Length);
        Assert.Equal(McpTestHarness.Start.ToUnixTimeSeconds(), registered.GetProperty("client_id_issued_at").GetInt64());
        Assert.Equal("Claude", registered.GetProperty("client_name").GetString());
        Assert.Equal(uris, Strings(registered.GetProperty("redirect_uris")));
        Assert.Equal("none", registered.GetProperty("token_endpoint_auth_method").GetString());
        Assert.Equal(["authorization_code", "refresh_token"], Strings(registered.GetProperty("grant_types")));
        Assert.Equal(["code"], Strings(registered.GetProperty("response_types")));
        Assert.Equal("none", await harness.Scalar<string>(
            "SELECT token_endpoint_auth_method FROM oauth_clients WHERE client_id = @id AND client_secret_hash IS NULL",
            ("id", clientId)));

        var unnamed = await OAuthTestKit.Register(client, new { redirect_uris = new[] { "https://cursor.example/cb" } });
        Assert.Equal("MCP Client", unnamed.GetProperty("client_name").GetString());
        Assert.NotEqual(clientId, unnamed.GetProperty("client_id").GetString());
    }

    [Fact]
    public async Task ConfidentialClientsReceiveTheirSecretOnceAndOnlyItsHashIsStored()
    {
        await using var harness = await McpTestHarness.Create();
        using var client = harness.Anonymous();

        var registered = await OAuthTestKit.Register(client, new
        {
            redirect_uris = new[] { OAuthTestKit.Redirect }, token_endpoint_auth_method = "client_secret_post",
        });

        var secret = registered.GetProperty("client_secret").GetString()!;
        Assert.StartsWith("fd_ocs_", secret);
        Assert.Equal(7 + 43, secret.Length);
        Assert.Equal(0, registered.GetProperty("client_secret_expires_at").GetInt32());
        Assert.Equal("client_secret_post", registered.GetProperty("token_endpoint_auth_method").GetString());
        Assert.Equal(SHA256.HashData(Encoding.UTF8.GetBytes(secret)),
            await harness.Scalar<byte[]>("SELECT client_secret_hash FROM oauth_clients"));
        Assert.Equal(0L, await harness.Scalar<long>(
            "SELECT count(*) FROM oauth_clients AS c WHERE strpos(row_to_json(c)::text, @secret) > 0", ("secret", secret[7..])));
    }

    public static TheoryData<string> UnsafeRedirectUris() => new()
    {
        OAuthTestKit.Redirect + "?code",
        OAuthTestKit.Redirect + "?error=x",
        OAuthTestKit.Redirect + "?state=",
        OAuthTestKit.Redirect + "?foo=1&state=x",
        OAuthTestKit.Redirect + "?%63ode=1",
        OAuthTestKit.Redirect + "?Code=1&code=2",
        "http://example.com/callback",
        "http://192.168.1.10/callback",
        "https://claude.ai/callback#fragment",
        "https://claude.ai/callback#",
        "/relative/callback",
        "relative/callback",
        "javascript:alert(1)",
        "data:text/html,hi",
        "https://user:pass@claude.ai/callback",
        "http://user@127.0.0.1/callback",
        "https://claude.ai/call back",
        " https://claude.ai/callback",
        "https://claude.ai/\u0001",
        "https://claude.ai/回呼",
        "https://claude.ai/" + new string('a', 2000),
        "",
    };

    [Theory]
    [MemberData(nameof(UnsafeRedirectUris))]
    public async Task UnsafeRedirectUrisAreRejected(string uri)
    {
        await using var harness = await McpTestHarness.Create();
        using var client = harness.Anonymous();

        await AssertRejected(client, new { redirect_uris = new[] { "https://claude.ai/ok", uri } }, "invalid_redirect_uri");
        Assert.Equal(0L, await harness.Scalar<long>("SELECT count(*) FROM oauth_clients"));
    }

    [Fact]
    public async Task RedirectUriListsMustBePresentAndBounded()
    {
        await using var harness = await McpTestHarness.Create();
        using var client = harness.Anonymous();

        await AssertRejected(client, new { client_name = "No redirects" }, "invalid_redirect_uri");
        await AssertRejected(client, new { redirect_uris = Array.Empty<string>() }, "invalid_redirect_uri");
        await AssertRejected(client, new { redirect_uris = new[] { "https://claude.ai/ok", null } }, "invalid_redirect_uri");
        await AssertRejected(client, new { redirect_uris = Enumerable.Range(0, 11).Select(i => $"https://claude.ai/{i}") },
            "invalid_redirect_uri");
        await OAuthTestKit.Register(client, new { redirect_uris = Enumerable.Range(0, 10).Select(i => $"https://claude.ai/{i}") });
        await OAuthTestKit.Register(client, new { redirect_uris = new[] { "https://claude.ai/" + new string('a', 1981) } });

        foreach (var body in new[] { "null", "", "{", "[]", """{"redirect_uris":"https://claude.ai/cb"}""",
                     """{"redirect_uris":["https://claude.ai/cb"],"client_name":7}""" })
        {
            using var content = new StringContent(body, Encoding.UTF8, "application/json");
            using var response = await client.PostAsync("/oauth/register", content);
            Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
            var error = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString();
            Assert.Equal(body == "null" ? "invalid_redirect_uri" : "invalid_client_metadata", error);
        }
    }

    [Fact]
    public async Task ClientMetadataIsValidated()
    {
        await using var harness = await McpTestHarness.Create();
        using var client = harness.Anonymous();
        var uris = new[] { OAuthTestKit.Redirect };

        foreach (var name in new[] { "", "   ", new string('n', 101), "Bad\u0007name" })
            await AssertRejected(client, new { redirect_uris = uris, client_name = name }, "invalid_client_metadata");
        await AssertRejected(client, new { redirect_uris = uris, token_endpoint_auth_method = "client_secret_basic" },
            "invalid_client_metadata");
        await AssertRejected(client, new { redirect_uris = uris, grant_types = new[] { "authorization_code", "implicit" } },
            "invalid_client_metadata");
        await AssertRejected(client, new { redirect_uris = uris, response_types = new[] { "token" } }, "invalid_client_metadata");
        await AssertRejected(client, new { redirect_uris = uris, response_types = new[] { "code", "token" } },
            "invalid_client_metadata");

        var longest = await OAuthTestKit.Register(client, new
        {
            redirect_uris = uris, client_name = new string('n', 100), token_endpoint_auth_method = "none",
            grant_types = Array.Empty<string>(),
        });
        Assert.Equal(new string('n', 100), longest.GetProperty("client_name").GetString());
        Assert.Equal(0L, await harness.Scalar<long>("SELECT count(*) FROM oauth_clients WHERE client_name <> @name",
            ("name", new string('n', 100))));
    }

    [Fact]
    public async Task RegistrationsAreCappedPerHour()
    {
        await using var harness = await McpTestHarness.Create();
        using var client = harness.Anonymous();
        await OAuthTestKit.Register(client, new { redirect_uris = new[] { OAuthTestKit.Redirect } });
        await harness.Scalar<object>("""
            INSERT INTO oauth_clients (client_id, client_name, redirect_uris, token_endpoint_auth_method, created_at)
            SELECT 'seed-' || n, 'Seed', ARRAY['https://claude.ai/cb'], 'none', @at FROM generate_series(1, 199) AS n;
            """, ("at", McpTestHarness.Start.AddMinutes(30)));
        harness.Clock.Now = McpTestHarness.Start.AddMinutes(45);

        using var capped = await OAuthTestKit.RegisterRaw(client, new { redirect_uris = new[] { OAuthTestKit.Redirect } });
        Assert.Equal(HttpStatusCode.TooManyRequests, capped.StatusCode);
        Assert.Equal("temporarily_unavailable", (await capped.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString());

        harness.Clock.Now = McpTestHarness.Start.AddMinutes(60);
        await OAuthTestKit.Register(client, new { redirect_uris = new[] { OAuthTestKit.Redirect } });
    }

    [Fact]
    public async Task OAuthEndpointsCapTheirRequestBodies()
    {
        await using var harness = await McpTestHarness.Create();
        var endpoints = harness.Factory.Services.GetRequiredService<EndpointDataSource>().Endpoints
            .OfType<RouteEndpoint>().ToArray();

        foreach (var path in new[] { "/oauth/register", "/oauth/token", "/oauth/revoke", "/api/oauth/authorize/decision" })
        {
            var endpoint = Assert.Single(endpoints, endpoint => endpoint.RoutePattern.RawText == path);
            Assert.Equal(16_384L, endpoint.Metadata.GetMetadata<IRequestSizeLimitMetadata>()?.MaxRequestBodySize);
        }
    }

    private static async Task AssertRejected(HttpClient client, object metadata, string error)
    {
        using var response = await OAuthTestKit.RegisterRaw(client, metadata);
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(error, body.GetProperty("error").GetString());
        Assert.False(string.IsNullOrEmpty(body.GetProperty("error_description").GetString()));
    }

    internal static string[] Strings(JsonElement array) =>
        array.EnumerateArray().Select(item => item.GetString()!).ToArray();
}
