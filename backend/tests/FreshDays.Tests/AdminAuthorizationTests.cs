using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Xunit;

namespace FreshDays.Tests;

public class AdminAuthorizationTests
{
    private static readonly string Id = Guid.NewGuid().ToString();

    /// <summary>Every admin route, plus unknown routes and malformed IDs that must not reveal anything before authorization.</summary>
    public static readonly (HttpMethod Method, string Path)[] Routes =
    [
        (HttpMethod.Get, "/api/admin/overview"), (HttpMethod.Get, "/api/admin/overview?days=99"),
        (HttpMethod.Get, "/api/admin/users"), (HttpMethod.Get, "/api/admin/users?page=0"),
        (HttpMethod.Get, $"/api/admin/users/{Id}"), (HttpMethod.Get, "/api/admin/users/not-a-guid"),
        (HttpMethod.Get, "/api/admin/households"), (HttpMethod.Get, $"/api/admin/households/{Id}"),
        (HttpMethod.Get, "/api/admin/households/not-a-guid"), (HttpMethod.Get, "/api/admin/audit-logs"),
        (HttpMethod.Post, $"/api/admin/users/{Id}/revoke-sessions"), (HttpMethod.Post, $"/api/admin/mcp-tokens/{Id}/revoke"),
        (HttpMethod.Post, $"/api/admin/oauth-grants/{Id}/revoke"), (HttpMethod.Post, $"/api/admin/invitations/{Id}/revoke"),
        (HttpMethod.Post, "/api/admin/invitations/not-a-guid/revoke"), (HttpMethod.Get, "/api/admin/unknown"),
        (HttpMethod.Delete, "/api/admin/users"), (HttpMethod.Get, "/api/admin"),
        (HttpMethod.Head, "/api/admin/overview"), (HttpMethod.Head, "/api/admin/unknown"),
        (HttpMethod.Options, "/api/admin/overview"), (HttpMethod.Options, "/api/admin/unknown"),
        (HttpMethod.Put, "/api/admin/overview"), (new HttpMethod("PROPFIND"), "/api/admin/users"),
    ];

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData(" , ,")]
    [InlineData("someone-else@gmail.com")]
    public async Task WithoutAMatchingAdminEmailEveryAdminRouteIsUnauthorizedOrForbidden(string? setting)
    {
        await using var harness = await McpTestHarness.Create(setting);
        using var anonymous = harness.Anonymous();
        using var signedIn = await harness.Browser("admin", AdminTestKit.AdminEmail);

        foreach (var (method, path) in Routes)
        {
            Assert.Equal(HttpStatusCode.Unauthorized, await AdminTestKit.Status(anonymous, method, path));
            Assert.Equal(HttpStatusCode.Forbidden, await AdminTestKit.Status(signedIn, method, path));
        }
        Assert.False((await signedIn.GetFromJsonAsync<JsonElement>("/api/auth/session")).GetProperty("isAdmin").GetBoolean());
    }

    [Fact]
    public async Task TheAllowListIgnoresCaseSpacesAndEmptyEntries()
    {
        Assert.Empty(AdminAccess.Parse(null));
        Assert.Empty(AdminAccess.Parse(" , "));
        Assert.Equal(["admin@gmail.com", "ops@corp.example"],
            AdminAccess.Parse("  ADMIN@Gmail.com , ,ops@corp.example,admin@gmail.com ").Order());

        await using var harness = await McpTestHarness.Create("  ADMIN@Gmail.COM , ,ops@corp.example ");
        using var anonymous = harness.Anonymous();
        using (var login = await harness.SignIn(anonymous, "admin", AdminTestKit.AdminEmail))
            Assert.True((await login.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("isAdmin").GetBoolean());
        var admin = anonymous;
        Assert.True((await admin.GetFromJsonAsync<JsonElement>("/api/auth/session")).GetProperty("isAdmin").GetBoolean());
        foreach (var (method, path) in Routes)
            Assert.NotEqual(HttpStatusCode.Forbidden, await AdminTestKit.Status(admin, method, path));
        Assert.Equal(HttpStatusCode.OK, await AdminTestKit.Status(admin, HttpMethod.Get, "/api/admin/overview"));
        Assert.Equal(HttpStatusCode.NotFound, await AdminTestKit.Status(admin, HttpMethod.Get, "/api/admin/unknown"));

        Assert.Equal(HttpStatusCode.NotFound, await AdminTestKit.Status(admin, HttpMethod.Head, "/api/admin/overview"));
        Assert.Equal(HttpStatusCode.NotFound, await AdminTestKit.Status(admin, HttpMethod.Options, "/api/admin/unknown"));

        // Only the email is compared: a listed custom-domain address is an administrator even though Google is not
        // authoritative for it.
        using var custom = await harness.Browser("ops", "OPS@corp.example");
        Assert.False(await harness.Scalar<bool>("SELECT google_email_authoritative FROM users WHERE google_sub = 'ops'"));
        Assert.True((await custom.GetFromJsonAsync<JsonElement>("/api/auth/session")).GetProperty("isAdmin").GetBoolean());
        Assert.Equal(HttpStatusCode.OK, await AdminTestKit.Status(custom, HttpMethod.Get, "/api/admin/overview"));

        using var member = await harness.Browser("member");
        var session = await member.GetFromJsonAsync<JsonElement>("/api/auth/session");
        Assert.False(session.GetProperty("isAdmin").GetBoolean());
        Assert.Equal(["avatarId", "canClaimLegacy", "displayName", "email", "isAdmin", "userId"], AdminTestKit.Names(session));
        Assert.Equal(HttpStatusCode.Forbidden, await AdminTestKit.Status(member, HttpMethod.Get, "/api/admin/users"));
    }

    [Fact]
    public async Task AdminRoutesNeedTheSessionCookieFromTheSameOrigin()
    {
        await using var harness = await AdminTestKit.Harness();
        using var admin = await AdminTestKit.Admin(harness);
        var household = await McpTestHarness.CreateHousehold(admin, "Home");
        var token = (await McpTestHarness.CreateToken(admin, household)).GetProperty("token").GetString();
        using var agent = harness.Agent(token);
        Assert.Equal(HttpStatusCode.Unauthorized, await AdminTestKit.Status(agent, HttpMethod.Get, "/api/admin/overview"));

        using var request = new HttpRequestMessage(HttpMethod.Post, $"/api/admin/users/{await McpTestHarness.UserId(admin)}/revoke-sessions");
        request.Headers.Add("Sec-Fetch-Site", "cross-site");
        using var response = await admin.SendAsync(request);
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Equal(1L, await harness.Scalar<long>("SELECT count(*) FROM app_sessions"));
    }

    [Fact]
    public async Task PhaseOneHasNoAdminApi()
    {
        await using var database = new PostgresTestDatabase();
        await database.Initialize();
        await using var factory = database.CreateFactory();
        using var client = factory.CreateClient();
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync("/api/admin/overview")).StatusCode);
    }
}
