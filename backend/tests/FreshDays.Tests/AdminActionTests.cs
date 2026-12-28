using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Xunit;

namespace FreshDays.Tests;

public class AdminActionTests
{
    private static readonly DateTimeOffset Start = McpTestHarness.Start;

    [Fact]
    public async Task RevokingSessionsSignsTheUserOutAndAuditsOnlyWhenSessionsWereRevoked()
    {
        await using var harness = await AdminTestKit.Harness();
        using var admin = await AdminTestKit.Admin(harness);
        using var phone = await harness.Browser("alice");
        using var laptop = await harness.Browser("alice");
        var alice = await McpTestHarness.UserId(phone);
        await harness.Scalar<object>("INSERT INTO app_sessions (token_hash, user_id, expires_at) VALUES ('\\x01', @user, @past)",
            ("user", alice), ("past", Start.AddMinutes(-1)));
        var path = $"/api/admin/users/{alice}/revoke-sessions";

        harness.Clock.Now = Start.AddMinutes(1);
        var revoked = await AdminTestKit.PostOk(admin, path);
        Assert.Equal("""{"revokedCount":2}""", revoked.GetRawText());
        Assert.Equal(0L, await harness.Scalar<long>("SELECT count(*) FROM app_sessions WHERE user_id = @user", ("user", alice)));
        Assert.Equal(HttpStatusCode.Unauthorized, (await phone.GetAsync("/api/auth/session")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await laptop.GetAsync("/api/households")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await admin.GetAsync("/api/auth/session")).StatusCode);

        var log = Assert.Single((await AdminTestKit.GetOk(admin, "/api/admin/audit-logs")).GetProperty("items").EnumerateArray());
        Assert.Equal(["action", "actorEmail", "actorUserId", "createdAt", "id", "summary", "targetId", "targetType"],
            AdminTestKit.Names(log));
        Assert.Equal((await McpTestHarness.UserId(admin), AdminTestKit.AdminEmail, "revoke_user_sessions", "user", alice.ToString(),
            Start.AddMinutes(1)), (log.GetProperty("actorUserId").GetGuid(), log.GetProperty("actorEmail").GetString(),
            log.GetProperty("action").GetString(), log.GetProperty("targetType").GetString(), log.GetProperty("targetId").GetString(),
            log.GetProperty("createdAt").GetDateTimeOffset()));
        Assert.Equal("撤銷使用者 alice@gmail.com 的 2 個登入工作階段。", log.GetProperty("summary").GetString());

        Assert.Equal("""{"revokedCount":0}""", (await AdminTestKit.PostOk(admin, path)).GetRawText());
        Assert.Equal(1L, await harness.Scalar<long>("SELECT count(*) FROM admin_audit_logs"));
        foreach (var id in new[] { Guid.NewGuid().ToString(), "not-a-guid" })
            Assert.Equal(HttpStatusCode.NotFound, await AdminTestKit.Status(admin, HttpMethod.Post, $"/api/admin/users/{id}/revoke-sessions"));
        Assert.Equal(HttpStatusCode.Forbidden, await AdminTestKit.Status(await harness.Browser("bob"), HttpMethod.Post, path));
        Assert.Equal(1L, await harness.Scalar<long>("SELECT count(*) FROM admin_audit_logs"));
    }

    [Fact]
    public async Task RevokingAnMcpTokenOnceStopsItAndRepeatsAreAlreadyRevokedWithoutAudit()
    {
        await using var harness = await AdminTestKit.Harness();
        using var admin = await AdminTestKit.Admin(harness);
        using var owner = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(owner, "Home");
        var token = await McpTestHarness.CreateToken(owner, household, "Claude 桌面版");
        var plaintext = token.GetProperty("token").GetString()!;
        var path = $"/api/admin/mcp-tokens/{token.GetProperty("id")}/revoke";
        Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, plaintext));

        var results = await Task.WhenAll(Enumerable.Range(0, 5).Select(_ => AdminTestKit.PostOk(admin, path)));
        Assert.Equal(1, results.Count(result => result.GetRawText() == """{"revoked":true,"alreadyRevoked":false}"""));
        Assert.Equal(4, results.Count(result => result.GetRawText() == """{"revoked":true,"alreadyRevoked":true}"""));
        Assert.Equal(HttpStatusCode.Unauthorized, await OAuthTestKit.McpStatus(harness, plaintext));
        Assert.Empty((await owner.GetFromJsonAsync<JsonElement>(McpTestHarness.Tokens(household))).EnumerateArray());

        var log = Assert.Single((await AdminTestKit.GetOk(admin, "/api/admin/audit-logs")).GetProperty("items").EnumerateArray());
        Assert.Equal(("revoke_mcp_token", "mcp_token", token.GetProperty("id").GetString()), (log.GetProperty("action").GetString(),
            log.GetProperty("targetType").GetString(), log.GetProperty("targetId").GetString()));
        Assert.Equal("撤銷 owner@gmail.com 在家庭「Home」的 MCP Token「Claude 桌面版」。", log.GetProperty("summary").GetString());
        Assert.DoesNotContain(plaintext[7..], log.GetProperty("summary").GetString());

        // A token the member revoked earlier is reported the same way, without an audit record.
        var other = await McpTestHarness.CreateToken(owner, household, "Other");
        using (var deleted = await owner.DeleteAsync($"{McpTestHarness.Tokens(household)}/{other.GetProperty("id")}"))
            Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        Assert.True((await AdminTestKit.PostOk(admin, $"/api/admin/mcp-tokens/{other.GetProperty("id")}/revoke"))
            .GetProperty("alreadyRevoked").GetBoolean());
        Assert.Equal(1L, await harness.Scalar<long>("SELECT count(*) FROM admin_audit_logs"));
        foreach (var id in new[] { Guid.NewGuid().ToString(), "fd_mcp_x" })
            Assert.Equal(HttpStatusCode.NotFound, await AdminTestKit.Status(admin, HttpMethod.Post, $"/api/admin/mcp-tokens/{id}/revoke"));
    }

    [Fact]
    public async Task RevokingAnOAuthGrantRevokesItsWholeFamilyOnce()
    {
        await using var harness = await AdminTestKit.Harness();
        using var admin = await AdminTestKit.Admin(harness);
        using var owner = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(owner, "Home");
        var first = await OAuthTestKit.Authorize(harness, owner, household);
        var tokens = await OAuthTestKit.Refresh(harness, first);
        var grant = (await owner.GetFromJsonAsync<JsonElement>(OAuthTestKit.Grants(household)))[0].GetProperty("grantId").GetGuid();
        var path = $"/api/admin/oauth-grants/{grant}/revoke";

        var results = await Task.WhenAll(Enumerable.Range(0, 4).Select(_ => AdminTestKit.PostOk(admin, path)));
        Assert.Equal(1, results.Count(result => !result.GetProperty("alreadyRevoked").GetBoolean()));
        Assert.All(results, result => Assert.True(result.GetProperty("revoked").GetBoolean()));
        Assert.Equal(HttpStatusCode.Unauthorized, await OAuthTestKit.McpStatus(harness, tokens.AccessToken));
        Assert.Equal(0L, await harness.Scalar<long>("""
            SELECT (SELECT count(*) FROM oauth_access_tokens WHERE revoked_at IS NULL)
                 + (SELECT count(*) FROM oauth_refresh_tokens WHERE revoked_at IS NULL)
            """));
        using (var client = harness.Anonymous())
            Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
                OAuthTestKit.RefreshForm(tokens.ClientId, tokens.RefreshToken)));
        Assert.Empty((await owner.GetFromJsonAsync<JsonElement>(OAuthTestKit.Grants(household))).EnumerateArray());

        var log = Assert.Single((await AdminTestKit.GetOk(admin, "/api/admin/audit-logs")).GetProperty("items").EnumerateArray());
        Assert.Equal(("revoke_oauth_grant", "oauth_grant", grant.ToString()), (log.GetProperty("action").GetString(),
            log.GetProperty("targetType").GetString(), log.GetProperty("targetId").GetString()));
        Assert.Equal("撤銷 owner@gmail.com 在家庭「Home」授權給「Claude」的 OAuth 存取。", log.GetProperty("summary").GetString());

        // A grant still waiting for its code to be exchanged is revoked by using up the code.
        var (verifier, challenge) = OAuthTestKit.Pkce();
        var clientId = await OAuthTestKit.RegisterClient(harness);
        var code = await OAuthTestKit.Code(owner, clientId, household, challenge);
        var pending = await harness.Scalar<Guid>("SELECT grant_id FROM oauth_authorization_codes WHERE used_at IS NULL");
        Assert.False((await AdminTestKit.PostOk(admin, $"/api/admin/oauth-grants/{pending}/revoke")).GetProperty("alreadyRevoked")
            .GetBoolean());
        using (var client = harness.Anonymous())
            Assert.Equal("invalid_grant", await OAuthTestKit.TokenError(client, HttpStatusCode.BadRequest,
                OAuthTestKit.CodeForm(clientId, code, verifier)));
        Assert.Equal(2L, await harness.Scalar<long>("SELECT count(*) FROM admin_audit_logs"));
        Assert.Equal(HttpStatusCode.NotFound, await AdminTestKit.Status(admin, HttpMethod.Post, $"/api/admin/oauth-grants/{Guid.NewGuid()}/revoke"));
        Assert.Equal(HttpStatusCode.NotFound, await AdminTestKit.Status(admin, HttpMethod.Post, "/api/admin/oauth-grants/x/revoke"));
    }

    [Fact]
    public async Task RevokingAnInvitationBlocksRedemptionAndAcceptedInvitationsConflict()
    {
        await using var harness = await AdminTestKit.Harness();
        using var admin = await AdminTestKit.Admin(harness);
        using var owner = await harness.Browser("owner");
        using var guest = await harness.Browser("guest");
        var household = await McpTestHarness.CreateHousehold(owner, "Home");
        var invitation = await AdminTestKit.Invite(owner, household, "guest@gmail.com");
        var path = $"/api/admin/invitations/{invitation.GetProperty("id")}/revoke";

        var results = await Task.WhenAll(Enumerable.Range(0, 4).Select(_ => AdminTestKit.PostOk(admin, path)));
        Assert.Equal(1, results.Count(result => result.GetRawText() == """{"revoked":true,"alreadyRevoked":false}"""));
        using (var redeemed = await guest.PostAsJsonAsync("/api/households/invitations/redeem",
                   new { token = invitation.GetProperty("token").GetString() }))
            Assert.Equal(HttpStatusCode.NotFound, redeemed.StatusCode);
        var log = Assert.Single((await AdminTestKit.GetOk(admin, "/api/admin/audit-logs")).GetProperty("items").EnumerateArray());
        Assert.Equal(("revoke_invitation", "invitation", invitation.GetProperty("id").GetString()),
            (log.GetProperty("action").GetString(), log.GetProperty("targetType").GetString(), log.GetProperty("targetId").GetString()));
        Assert.Equal("撤銷家庭「Home」寄給 guest@gmail.com 的邀請。", log.GetProperty("summary").GetString());
        Assert.DoesNotContain(invitation.GetProperty("token").GetString()!, log.GetProperty("summary").GetString());

        var ownerRevoked = await AdminTestKit.Invite(owner, household, "later@gmail.com");
        using (var deleted = await owner.DeleteAsync($"/api/households/{household}/invitations/{ownerRevoked.GetProperty("id")}"))
            Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        Assert.True((await AdminTestKit.PostOk(admin, $"/api/admin/invitations/{ownerRevoked.GetProperty("id")}/revoke"))
            .GetProperty("alreadyRevoked").GetBoolean());

        var accepted = await AdminTestKit.Invite(owner, household, "guest@gmail.com");
        using (var redeemed = await guest.PostAsJsonAsync("/api/households/invitations/redeem",
                   new { token = accepted.GetProperty("token").GetString() }))
            Assert.Equal(HttpStatusCode.Created, redeemed.StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, await AdminTestKit.Status(admin, HttpMethod.Post,
            $"/api/admin/invitations/{accepted.GetProperty("id")}/revoke"));
        Assert.Equal(1L, await harness.Scalar<long>("SELECT count(*) FROM admin_audit_logs"));
        Assert.Equal(HttpStatusCode.NotFound, await AdminTestKit.Status(admin, HttpMethod.Post, $"/api/admin/invitations/{Guid.NewGuid()}/revoke"));
    }

    [Fact]
    public async Task AuditLogsAreNewestFirstAndKeepTheirActorAfterTheAccountIsDeleted()
    {
        await using var harness = await McpTestHarness.Create($"{AdminTestKit.AdminEmail},second@gmail.com");
        using var admin = await AdminTestKit.Admin(harness);
        using var second = await harness.Browser("second");
        var adminId = await McpTestHarness.UserId(admin);
        await harness.Scalar<object>("""
            INSERT INTO admin_audit_logs (id, actor_user_id, actor_email, action, target_type, target_id, summary, created_at)
            SELECT ('00000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid, @admin, 'admin@gmail.com',
                   'revoke_user_sessions', 'user', 'target-' || n, 'summary ' || n,
                   @start + make_interval(mins => n / 2)
            FROM generate_series(1, 12) AS n;
            """, ("admin", adminId), ("start", Start));

        var first = await AdminTestKit.GetOk(admin, "/api/admin/audit-logs?pageSize=5");
        Assert.Equal((12L, 1, 5), (first.GetProperty("total").GetInt64(), first.GetProperty("page").GetInt32(),
            first.GetProperty("pageSize").GetInt32()));
        Assert.Equal(["target-12", "target-11", "target-10", "target-9", "target-8"], Targets(first));
        Assert.Equal(["target-2", "target-1"], Targets(await AdminTestKit.GetOk(admin, "/api/admin/audit-logs?page=3&pageSize=5")));
        Assert.Equal(12, Targets(await AdminTestKit.GetOk(admin, "/api/admin/audit-logs")).Length);
        var recent = (await AdminTestKit.GetOk(second, "/api/admin/overview")).GetProperty("recentAuditLogs");
        Assert.Equal(Enumerable.Range(3, 10).Reverse().Select(n => $"target-{n}"), recent.EnumerateArray()
            .Select(log => log.GetProperty("targetId").GetString()));
        foreach (var query in new[] { "page=0", "pageSize=51", "pageSize=x" })
            Assert.Equal(HttpStatusCode.BadRequest, await AdminTestKit.Status(admin, HttpMethod.Get, $"/api/admin/audit-logs?{query}"));

        using (var deleted = await admin.DeleteAsync("/api/auth/account?confirm=true"))
            Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        var orphaned = (await AdminTestKit.GetOk(second, "/api/admin/audit-logs?pageSize=1")).GetProperty("items")[0];
        Assert.Equal((JsonValueKind.Null, "admin@gmail.com"), (orphaned.GetProperty("actorUserId").ValueKind,
            orphaned.GetProperty("actorEmail").GetString()));
    }

    private static string[] Targets(JsonElement page) =>
        page.GetProperty("items").EnumerateArray().Select(log => log.GetProperty("targetId").GetString()!).ToArray();
}
