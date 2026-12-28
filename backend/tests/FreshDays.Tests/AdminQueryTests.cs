using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace FreshDays.Tests;

public class AdminQueryTests
{
    // 2026-12-21 10:00 in Asia/Taipei.
    private static readonly DateTimeOffset Start = McpTestHarness.Start;
    // The 7-day window starts at 2026-12-15 00:00 in Taipei.
    private static readonly DateTimeOffset WeekStart = new(2026, 12, 14, 16, 0, 0, TimeSpan.Zero);
    // 2026-12-21 00:30 in Taipei, still 2026-12-20 in UTC.
    private static readonly DateTimeOffset Night = new(2026, 12, 20, 16, 30, 0, TimeSpan.Zero);
    private static readonly Guid LegacyUser = new("11111111-1111-1111-1111-111111111111");

    /// <summary>
    /// Users: legacy (no times), old (40 days ago), mid (20 days ago, owns Mid), edge-out and edge-in (either side of
    /// the 7-day window), night (owns Quiet, member of Home) and admin (owns Home). All private content contains "秘密".
    /// </summary>
    private sealed record Scenario(McpTestHarness Harness, HttpClient Admin, HttpClient Mid, HttpClient Night,
        Guid Home, Guid MidHousehold, Guid Quiet, Guid AdminId, Guid MidId, Guid NightId, JsonElement HomeToken,
        OAuthTokens MidGrant, Guid Pending, string[] Secrets) : IAsyncDisposable
    {
        public async ValueTask DisposeAsync()
        {
            Admin.Dispose();
            Mid.Dispose();
            Night.Dispose();
            await Harness.DisposeAsync();
        }
    }

    private static async Task<Scenario> Build()
    {
        var harness = await AdminTestKit.Harness();
        var clock = harness.Clock;
        clock.Now = Start.AddDays(-40);
        (await harness.Browser("old")).Dispose();
        await harness.Scalar<object>("""
            INSERT INTO users (id, google_sub, email, google_email_authoritative)
            VALUES ('11111111-1111-1111-1111-111111111111', 'legacy', 'legacy@gmail.com', TRUE);
            """);

        clock.Now = Start.AddDays(-20);
        var mid = await harness.Browser("mid");
        var midHousehold = await McpTestHarness.CreateHousehold(mid, "Mid");
        await AdminTestKit.AddInventory(mid, midHousehold, new { name = "秘密-mid-food" });
        var revoked = await McpTestHarness.CreateToken(mid, midHousehold, "Old agent");

        clock.Now = WeekStart.AddMinutes(-1);
        (await harness.Browser("edge-out")).Dispose();
        mid.Dispose();
        mid = await harness.Browser("mid");
        await AdminTestKit.AddShopping(mid, midHousehold, "秘密-mid-shopping");
        using (var deleted = await mid.DeleteAsync($"{McpTestHarness.Tokens(midHousehold)}/{revoked.GetProperty("id")}"))
            Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        clock.Now = WeekStart;
        (await harness.Browser("edge-in")).Dispose();

        clock.Now = Night;
        var night = await harness.Browser("night");
        var quiet = await McpTestHarness.CreateHousehold(night, "Quiet");
        var quietToken = await McpTestHarness.CreateToken(night, quiet, "Quiet agent");

        clock.Now = Start;
        var admin = await AdminTestKit.Admin(harness);
        var home = await McpTestHarness.CreateHousehold(admin, "Home");
        await McpTestHarness.Join(admin, night, home, "night@gmail.com");
        using (var label = await night.PutAsJsonAsync($"/api/households/{home}/members/me", new { roleLabel = "爸爸" }))
            Assert.Equal(HttpStatusCode.OK, label.StatusCode);
        foreach (var item in new object[]
                 {
                     new { name = "秘密-today", expiresAt = "2026-12-21", note = "秘密-note" },
                     new { name = "秘密-soon", expiresAt = "2026-12-24" },
                     new { name = "秘密-later", expiresAt = "2026-12-25" },
                     new { name = "秘密-expired", expiresAt = "2026-12-20" },
                     new { name = "秘密-used", expiresAt = "2026-12-01", status = "consumed" },
                     new { name = "秘密-no-date" },
                 })
            await AdminTestKit.AddInventory(admin, home, item);
        await AdminTestKit.AddShopping(admin, home, "秘密-rice");
        await AdminTestKit.AddShopping(admin, home, "秘密-salt", completed: true);
        await harness.Scalar<object>("""
            INSERT INTO inventory_items (household_id, id, name, position, expires_at)
            VALUES (@home, 'bad-date', '秘密-bad-date', 9, '"2026-02-30"'), (@home, 'number', '秘密-number', 10, '42');
            INSERT INTO shopping_items (household_id, id, name, position, completed)
            VALUES (@home, 'zero', '秘密-zero', 9, '0'), (@home, 'yes', '秘密-yes', 10, '"yes"'), (@home, 'none', '秘密-none', 11, NULL);
            """, ("home", home));

        var homeToken = await McpTestHarness.CreateToken(admin, home, "Home agent");
        using (var agent = harness.Agent(homeToken.GetProperty("token").GetString()))
            await harness.Call(agent, "list_inventory");
        var midGrant = await OAuthTestKit.Authorize(harness, mid, midHousehold);
        Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, midGrant.AccessToken));
        await harness.Scalar<object>("""
            UPDATE users SET last_active_at = @earlier WHERE google_sub = 'mid';
            UPDATE mcp_api_tokens SET last_used_at = @later WHERE id = @revoked;
            UPDATE mcp_api_tokens SET last_used_at = @stale WHERE id = @quiet;
            """, ("earlier", Start.AddHours(-1)), ("later", Start.AddHours(1)), ("revoked", revoked.GetProperty("id").GetGuid()),
            ("stale", Start.AddDays(-8)), ("quiet", quietToken.GetProperty("id").GetGuid()));

        using (var response = await admin.PostAsync($"/api/households/{home}/line-binding", null))
        {
            var command = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("command").GetString()!;
            Assert.True(await harness.Factory.Services.GetRequiredService<LineHouseholdStore>()
                .Bind("U秘密line", command["綁定 ".Length..], CancellationToken.None));
        }
        var pending = (await AdminTestKit.Invite(admin, home, "pending@gmail.com")).GetProperty("id").GetGuid();
        var revokedInvitation = (await AdminTestKit.Invite(admin, home, "revoked@gmail.com")).GetProperty("id").GetGuid();
        using (var deleted = await admin.DeleteAsync($"/api/households/{home}/invitations/{revokedInvitation}"))
            Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        var expired = await AdminTestKit.Invite(admin, home, "expired@gmail.com");
        await harness.Scalar<object>("UPDATE household_invitations SET expires_at = @past WHERE id = @id",
            ("past", Start.AddMinutes(-1)), ("id", expired.GetProperty("id").GetGuid()));
        await harness.Scalar<object>("UPDATE users SET display_name = NULL WHERE google_sub = 'night'");

        var secrets = new[]
        {
            "秘密", homeToken.GetProperty("token").GetString()!, homeToken.GetProperty("token").GetString()![11..],
            quietToken.GetProperty("token").GetString()![11..], midGrant.AccessToken, midGrant.RefreshToken,
            midGrant.AccessToken[7..], midGrant.RefreshToken[7..], expired.GetProperty("token").GetString()!,
            Hex(homeToken.GetProperty("token").GetString()!), Base64(homeToken.GetProperty("token").GetString()!),
        };
        return new Scenario(harness, admin, mid, night, home, midHousehold, quiet, await McpTestHarness.UserId(admin),
            await McpTestHarness.UserId(mid), await McpTestHarness.UserId(night), homeToken, midGrant, pending, secrets);
    }

    [Fact]
    public async Task OverviewCountsWindowsByTaipeiDaysAndIgnoresHistoricNullTimes()
    {
        await using var scenario = await Build();
        var admin = scenario.Admin;
        var overview = await AdminTestKit.GetOk(admin, "/api/admin/overview");
        Assert.Equal(["days", "kpis", "recentAuditLogs", "series"], AdminTestKit.Names(overview));
        Assert.Equal(14, overview.GetProperty("days").GetInt32());
        var kpis = overview.GetProperty("kpis");
        Assert.Equal(new Dictionary<string, long>
        {
            ["totalUsers"] = 7, ["newUsers7d"] = 3, ["newUsers30d"] = 5,
            ["totalHouseholds"] = 4, ["newHouseholds7d"] = 2, ["newHouseholds30d"] = 3,
            ["activeHouseholds7d"] = 1, ["activeHouseholds30d"] = 2,
            ["activeInventoryCount"] = 8, ["expiringSoonInventoryCount"] = 2, ["expiredInventoryCount"] = 1,
            ["pendingShoppingCount"] = 4, ["lineBoundHouseholdsCount"] = 1,
            ["mcpEnabledHouseholdsCount"] = 3, ["mcpActiveHouseholds7d"] = 2,
        }, kpis.EnumerateObject().ToDictionary(property => property.Name, property => property.Value.GetInt64()));
        Assert.Empty(overview.GetProperty("recentAuditLogs").EnumerateArray());

        var series = overview.GetProperty("series").EnumerateArray().ToArray();
        Assert.Equal(14, series.Length);
        Assert.Equal("2026-12-08", series[0].GetProperty("date").GetString());
        Assert.Equal("2026-12-21", series[^1].GetProperty("date").GetString());
        Assert.Equal(["activeHouseholds", "date", "newHouseholds", "newUsers"], AdminTestKit.Names(series[0]));
        var expected = new Dictionary<string, (long Users, long Households, long Active)>
        {
            ["2026-12-14"] = (1, 0, 1), ["2026-12-15"] = (1, 0, 0), ["2026-12-21"] = (2, 2, 1),
        };
        foreach (var day in series)
            Assert.Equal(expected.GetValueOrDefault(day.GetProperty("date").GetString()!),
                (day.GetProperty("newUsers").GetInt64(), day.GetProperty("newHouseholds").GetInt64(),
                 day.GetProperty("activeHouseholds").GetInt64()));

        var month = await AdminTestKit.GetOk(admin, "/api/admin/overview?days=30");
        Assert.Equal(30, month.GetProperty("days").GetInt32());
        var monthSeries = month.GetProperty("series").EnumerateArray().ToArray();
        Assert.Equal(30, monthSeries.Length);
        Assert.Equal("2026-11-22", monthSeries[0].GetProperty("date").GetString());
        var december = monthSeries.Single(day => day.GetProperty("date").GetString() == "2026-12-01");
        Assert.Equal((1L, 1L, 1L), (december.GetProperty("newUsers").GetInt64(), december.GetProperty("newHouseholds").GetInt64(),
            december.GetProperty("activeHouseholds").GetInt64()));
        Assert.Equal(kpis.GetProperty("newUsers30d").GetInt64(), monthSeries.Sum(day => day.GetProperty("newUsers").GetInt64()));
        Assert.Equal(overview.GetProperty("kpis").ToString(), month.GetProperty("kpis").ToString());
        Assert.Equal(14, (await AdminTestKit.GetOk(admin, "/api/admin/overview?days=14")).GetProperty("days").GetInt32());

        foreach (var query in new[] { "7", "0", "abc", "", "14&days=30", "+14", "30.0" })
            Assert.Equal(HttpStatusCode.BadRequest, await AdminTestKit.Status(admin, HttpMethod.Get, $"/api/admin/overview?days={query}"));
    }

    [Fact]
    public async Task UsersArePagedSearchedAndSummarizedWithoutPrivateContent()
    {
        await using var scenario = await Build();
        var admin = scenario.Admin;
        using (var renamed = await scenario.Mid.PutAsJsonAsync("/api/auth/profile", new { displayName = "小美 Mei", avatarId = "egg" }))
            Assert.Equal(HttpStatusCode.OK, renamed.StatusCode);
        await scenario.Harness.Scalar<object>("""
            INSERT INTO app_sessions (token_hash, user_id, expires_at) VALUES ('\x01', @admin, @past);
            """, ("admin", scenario.AdminId), ("past", Start.AddMinutes(-1)));

        var all = await AdminTestKit.GetOk(admin, "/api/admin/users");
        Assert.Equal(["items", "page", "pageSize", "total"], AdminTestKit.Names(all));
        Assert.Equal((7L, 1, 20), (all.GetProperty("total").GetInt64(), all.GetProperty("page").GetInt32(),
            all.GetProperty("pageSize").GetInt32()));
        Assert.Equal(["admin@gmail.com", "night@gmail.com", "edge-in@gmail.com", "edge-out@gmail.com", "mid@gmail.com",
            "old@gmail.com", "legacy@gmail.com"], Emails(all));

        var adminRow = all.GetProperty("items")[0];
        Assert.Equal(["activeMcpTokenCount", "activeOAuthGrantCount", "activeSessionCount", "avatarId", "createdAt",
            "displayName", "email", "householdCount", "id", "lastActiveAt"], AdminTestKit.Names(adminRow));
        Assert.Equal(scenario.AdminId, adminRow.GetProperty("id").GetGuid());
        Assert.Equal("admin", adminRow.GetProperty("displayName").GetString());
        Assert.Equal("onigiri", adminRow.GetProperty("avatarId").GetString());
        Assert.Equal(Start, adminRow.GetProperty("createdAt").GetDateTimeOffset());
        Assert.Equal(Start, adminRow.GetProperty("lastActiveAt").GetDateTimeOffset());
        Assert.Equal((1L, 1L, 1L, 0L), Counts(adminRow));

        var midRow = all.GetProperty("items")[4];
        Assert.Equal("小美 Mei", midRow.GetProperty("displayName").GetString());
        Assert.Equal(Start.AddDays(-20), midRow.GetProperty("createdAt").GetDateTimeOffset());
        // The OAuth grant was used at Start, after the user's own activity; the revoked token's later use is ignored.
        Assert.Equal(Start, midRow.GetProperty("lastActiveAt").GetDateTimeOffset());
        Assert.Equal((1L, 1L, 0L, 1L), Counts(midRow));
        Assert.Equal(2L, all.GetProperty("items")[1].GetProperty("householdCount").GetInt64());
        Assert.Equal("night", all.GetProperty("items")[1].GetProperty("displayName").GetString());

        var legacy = all.GetProperty("items")[6];
        Assert.Equal("legacy", legacy.GetProperty("displayName").GetString());
        Assert.Equal(JsonValueKind.Null, legacy.GetProperty("createdAt").ValueKind);
        Assert.Equal(JsonValueKind.Null, legacy.GetProperty("lastActiveAt").ValueKind);
        Assert.Equal((0L, 0L, 0L, 0L), Counts(legacy));

        var second = await AdminTestKit.GetOk(admin, "/api/admin/users?page=2&pageSize=3");
        Assert.Equal(["edge-out@gmail.com", "mid@gmail.com", "old@gmail.com"], Emails(second));
        Assert.Equal((7L, 2, 3), (second.GetProperty("total").GetInt64(), second.GetProperty("page").GetInt32(),
            second.GetProperty("pageSize").GetInt32()));
        Assert.Equal(["legacy@gmail.com"], Emails(await AdminTestKit.GetOk(admin, "/api/admin/users?page=3&pageSize=3")));
        var beyond = await AdminTestKit.GetOk(admin, "/api/admin/users?page=4&pageSize=3");
        Assert.Empty(Emails(beyond));
        Assert.Equal(7L, beyond.GetProperty("total").GetInt64());
        Assert.Equal(7, Emails(await AdminTestKit.GetOk(admin, "/api/admin/users?pageSize=50")).Length);

        Assert.Equal(["admin@gmail.com"], Emails(await AdminTestKit.GetOk(admin, "/api/admin/users?q=%20ADMIN%20")));
        var mei = await AdminTestKit.GetOk(admin, "/api/admin/users?q=mEi");
        Assert.Equal(["mid@gmail.com"], Emails(mei));
        Assert.Equal(1L, mei.GetProperty("total").GetInt64());
        Assert.Equal(["edge-in@gmail.com", "edge-out@gmail.com"], Emails(await AdminTestKit.GetOk(admin, "/api/admin/users?q=edge")));
        Assert.Equal(7, Emails(await AdminTestKit.GetOk(admin, "/api/admin/users?q=%20%20")).Length);
        Assert.Empty(Emails(await AdminTestKit.GetOk(admin, "/api/admin/users?q=%25")));

        foreach (var query in new[] { "page=0", "page=-1", "page=abc", "page=", "page=1&page=2", "pageSize=0", "pageSize=51",
                     "pageSize=2.5", "q=a&q=b", "q=a%00b", "page=99999999999" })
        {
            Assert.Equal(HttpStatusCode.BadRequest, await AdminTestKit.Status(admin, HttpMethod.Get, $"/api/admin/users?{query}"));
            Assert.Equal(HttpStatusCode.BadRequest, await AdminTestKit.Status(admin, HttpMethod.Get, $"/api/admin/households?{query}"));
        }
        AssertPrivate(scenario, all, second, mei);
    }

    [Fact]
    public async Task UserDetailsListMembershipsSessionsAndValidCredentials()
    {
        await using var scenario = await Build();
        var admin = scenario.Admin;
        scenario.Harness.Clock.Now = Start.AddHours(1);
        using var again = await AdminTestKit.Admin(scenario.Harness);

        var detail = await AdminTestKit.GetOk(admin, $"/api/admin/users/{scenario.AdminId}");
        Assert.Equal(["avatarId", "createdAt", "displayName", "email", "households", "id", "lastActiveAt", "mcpTokens",
            "oauthGrants", "sessions"], AdminTestKit.Names(detail));
        Assert.Equal("admin@gmail.com", detail.GetProperty("email").GetString());
        Assert.Equal(Start.AddHours(1), detail.GetProperty("lastActiveAt").GetDateTimeOffset());
        var sessions = detail.GetProperty("sessions");
        Assert.Equal(2, sessions.GetProperty("activeCount").GetInt64());
        Assert.Equal(Start.AddDays(7), sessions.GetProperty("nextExpiresAt").GetDateTimeOffset());
        Assert.Equal(Start.AddHours(1).AddDays(7), sessions.GetProperty("latestExpiresAt").GetDateTimeOffset());
        var household = Assert.Single(detail.GetProperty("households").EnumerateArray());
        Assert.Equal(["householdId", "householdName", "joinedAt", "role", "roleLabel"], AdminTestKit.Names(household));
        Assert.Equal((scenario.Home, "Home", "owner", JsonValueKind.Null, Start),
            (household.GetProperty("householdId").GetGuid(), household.GetProperty("householdName").GetString(),
             household.GetProperty("role").GetString(), household.GetProperty("roleLabel").ValueKind,
             household.GetProperty("joinedAt").GetDateTimeOffset()));
        var token = Assert.Single(detail.GetProperty("mcpTokens").EnumerateArray());
        Assert.Equal(["createdAt", "householdId", "householdName", "id", "lastUsedAt", "name", "tokenPrefix"],
            AdminTestKit.Names(token));
        Assert.Equal(scenario.HomeToken.GetProperty("id").GetGuid(), token.GetProperty("id").GetGuid());
        Assert.Equal(scenario.HomeToken.GetProperty("tokenPrefix").GetString(), token.GetProperty("tokenPrefix").GetString());
        Assert.Equal(("Home agent", "Home", Start, Start), (token.GetProperty("name").GetString(),
            token.GetProperty("householdName").GetString(), token.GetProperty("createdAt").GetDateTimeOffset(),
            token.GetProperty("lastUsedAt").GetDateTimeOffset()));
        Assert.Empty(detail.GetProperty("oauthGrants").EnumerateArray());

        var mid = await AdminTestKit.GetOk(admin, $"/api/admin/users/{scenario.MidId}");
        Assert.Empty(mid.GetProperty("mcpTokens").EnumerateArray());
        Assert.Equal(Start.AddDays(-20), mid.GetProperty("households")[0].GetProperty("joinedAt").GetDateTimeOffset());
        var grant = Assert.Single(mid.GetProperty("oauthGrants").EnumerateArray());
        Assert.Equal(["clientName", "createdAt", "grantId", "householdId", "householdName", "lastUsedAt"], AdminTestKit.Names(grant));
        Assert.Equal(("Claude", scenario.MidHousehold, "Mid", Start, Start), (grant.GetProperty("clientName").GetString(),
            grant.GetProperty("householdId").GetGuid(), grant.GetProperty("householdName").GetString(),
            grant.GetProperty("createdAt").GetDateTimeOffset(), grant.GetProperty("lastUsedAt").GetDateTimeOffset()));

        var night = await AdminTestKit.GetOk(admin, $"/api/admin/users/{scenario.NightId}");
        Assert.Equal("night", night.GetProperty("displayName").GetString());
        Assert.Equal(["Home", "Quiet"], night.GetProperty("households").EnumerateArray()
            .Select(row => row.GetProperty("householdName").GetString()));
        Assert.Equal("爸爸", night.GetProperty("households")[0].GetProperty("roleLabel").GetString());

        var legacy = await AdminTestKit.GetOk(admin, $"/api/admin/users/{LegacyUser}");
        Assert.Equal((0L, JsonValueKind.Null, JsonValueKind.Null), (legacy.GetProperty("sessions").GetProperty("activeCount").GetInt64(),
            legacy.GetProperty("sessions").GetProperty("nextExpiresAt").ValueKind, legacy.GetProperty("createdAt").ValueKind));

        foreach (var id in new[] { Guid.NewGuid().ToString(), "not-a-guid", "12345" })
            Assert.Equal(HttpStatusCode.NotFound, await AdminTestKit.Status(admin, HttpMethod.Get, $"/api/admin/users/{id}"));
        AssertPrivate(scenario, detail, mid, night);
    }

    [Fact]
    public async Task HouseholdsArePagedSearchedAndDescribedWithCountsOnly()
    {
        await using var scenario = await Build();
        var admin = scenario.Admin;
        var all = await AdminTestKit.GetOk(admin, "/api/admin/households");
        Assert.Equal(4L, all.GetProperty("total").GetInt64());
        Assert.Equal(["Home", "Quiet", "Mid", "鮮日子"], HouseholdNames(all));
        var home = all.GetProperty("items")[0];
        Assert.Equal(["activeInventoryCount", "createdAt", "expiredCount", "expiringSoonCount", "id", "lastActiveAt", "lineBound",
            "memberCount", "name", "pendingInvitationCount", "pendingShoppingCount"], AdminTestKit.Names(home));
        Assert.Equal((scenario.Home, Start, Start), (home.GetProperty("id").GetGuid(), home.GetProperty("createdAt").GetDateTimeOffset(),
            home.GetProperty("lastActiveAt").GetDateTimeOffset()));
        Assert.Equal((2L, 7L, 2L, 1L, 3L, true, 1L), (home.GetProperty("memberCount").GetInt64(),
            home.GetProperty("activeInventoryCount").GetInt64(), home.GetProperty("expiringSoonCount").GetInt64(),
            home.GetProperty("expiredCount").GetInt64(), home.GetProperty("pendingShoppingCount").GetInt64(),
            home.GetProperty("lineBound").GetBoolean(), home.GetProperty("pendingInvitationCount").GetInt64()));
        var quiet = all.GetProperty("items")[1];
        Assert.Equal((1L, 0L, 0L, false, JsonValueKind.Null), (quiet.GetProperty("memberCount").GetInt64(),
            quiet.GetProperty("activeInventoryCount").GetInt64(), quiet.GetProperty("pendingShoppingCount").GetInt64(),
            quiet.GetProperty("lineBound").GetBoolean(), quiet.GetProperty("lastActiveAt").ValueKind));
        var legacy = all.GetProperty("items")[3];
        Assert.Equal((JsonValueKind.Null, 0L), (legacy.GetProperty("createdAt").ValueKind, legacy.GetProperty("memberCount").GetInt64()));

        Assert.Equal(["Home"], HouseholdNames(await AdminTestKit.GetOk(admin, "/api/admin/households?q=hOME")));
        Assert.Equal(["鮮日子"], HouseholdNames(await AdminTestKit.GetOk(admin, "/api/admin/households?q=鮮")));
        var page = await AdminTestKit.GetOk(admin, "/api/admin/households?page=2&pageSize=2");
        Assert.Equal(["Mid", "鮮日子"], HouseholdNames(page));
        Assert.Equal((4L, 2, 2), (page.GetProperty("total").GetInt64(), page.GetProperty("page").GetInt32(),
            page.GetProperty("pageSize").GetInt32()));

        var detail = await AdminTestKit.GetOk(admin, $"/api/admin/households/{scenario.Home}");
        Assert.Equal(["createdAt", "id", "inventory", "lastActiveAt", "line", "mcpTokens", "members", "name", "oauthGrants",
            "pendingInvitations", "shopping"], AdminTestKit.Names(detail));
        Assert.Equal("""{"activeCount":7,"expiringSoonCount":2,"expiredCount":1,"consumedCount":1}""",
            detail.GetProperty("inventory").GetRawText());
        Assert.Equal("""{"pendingCount":3,"completedCount":2}""", detail.GetProperty("shopping").GetRawText());
        var line = detail.GetProperty("line");
        Assert.Equal(["bindingCount", "boundAt", "isBound"], AdminTestKit.Names(line));
        Assert.Equal((true, Start, 1L), (line.GetProperty("isBound").GetBoolean(), line.GetProperty("boundAt").GetDateTimeOffset(),
            line.GetProperty("bindingCount").GetInt64()));
        var members = detail.GetProperty("members").EnumerateArray().ToArray();
        Assert.Equal(["avatarId", "displayName", "email", "joinedAt", "role", "roleLabel", "userId"], AdminTestKit.Names(members[0]));
        Assert.Equal([("admin", "owner", (string?)null), ("night", "member", "爸爸")], members.Select(member =>
            (member.GetProperty("displayName").GetString()!, member.GetProperty("role").GetString()!,
             member.GetProperty("roleLabel").GetString())));
        Assert.Equal(scenario.NightId, members[1].GetProperty("userId").GetGuid());
        Assert.Equal(("night@gmail.com", Start), (members[1].GetProperty("email").GetString(),
            members[1].GetProperty("joinedAt").GetDateTimeOffset()));
        var invitation = Assert.Single(detail.GetProperty("pendingInvitations").EnumerateArray());
        Assert.Equal(["createdAt", "expiresAt", "id", "invitedEmail"], AdminTestKit.Names(invitation));
        Assert.Equal((scenario.Pending, "pending@gmail.com", Start, Start.AddDays(7)), (invitation.GetProperty("id").GetGuid(),
            invitation.GetProperty("invitedEmail").GetString(), invitation.GetProperty("createdAt").GetDateTimeOffset(),
            invitation.GetProperty("expiresAt").GetDateTimeOffset()));
        var token = Assert.Single(detail.GetProperty("mcpTokens").EnumerateArray());
        Assert.Equal(["createdAt", "id", "lastUsedAt", "name", "tokenPrefix", "userEmail", "userId"], AdminTestKit.Names(token));
        Assert.Equal((scenario.AdminId, "admin@gmail.com"), (token.GetProperty("userId").GetGuid(), token.GetProperty("userEmail").GetString()));
        Assert.Empty(detail.GetProperty("oauthGrants").EnumerateArray());

        var mid = await AdminTestKit.GetOk(admin, $"/api/admin/households/{scenario.MidHousehold}");
        Assert.Empty(mid.GetProperty("mcpTokens").EnumerateArray());
        var grant = Assert.Single(mid.GetProperty("oauthGrants").EnumerateArray());
        Assert.Equal(["clientName", "createdAt", "grantId", "lastUsedAt", "userEmail", "userId"], AdminTestKit.Names(grant));
        Assert.Equal((scenario.MidId, "mid@gmail.com", "Claude"), (grant.GetProperty("userId").GetGuid(),
            grant.GetProperty("userEmail").GetString(), grant.GetProperty("clientName").GetString()));
        Assert.Equal(WeekStart.AddMinutes(-1), mid.GetProperty("lastActiveAt").GetDateTimeOffset());

        var legacyDetail = await AdminTestKit.GetOk(admin, $"/api/admin/households/{PostgresStore.LegacyHouseholdId}");
        Assert.Equal("""{"isBound":false,"boundAt":null,"bindingCount":0}""", legacyDetail.GetProperty("line").GetRawText());
        Assert.Equal(JsonValueKind.Null, legacyDetail.GetProperty("createdAt").ValueKind);
        Assert.Empty(legacyDetail.GetProperty("members").EnumerateArray());

        foreach (var id in new[] { Guid.NewGuid().ToString(), "not-a-guid" })
            Assert.Equal(HttpStatusCode.NotFound, await AdminTestKit.Status(admin, HttpMethod.Get, $"/api/admin/households/{id}"));
        AssertPrivate(scenario, all, detail, mid);
    }

    [Fact]
    public async Task NoAdminResponseRevealsPrivateContentTokensOrLineUserIds()
    {
        await using var scenario = await Build();
        var admin = scenario.Admin;
        await AdminTestKit.PostOk(admin, $"/api/admin/mcp-tokens/{scenario.HomeToken.GetProperty("id")}/revoke");
        await AdminTestKit.PostOk(admin, $"/api/admin/invitations/{scenario.Pending}/revoke");
        var paths = new List<string> { "/api/admin/overview", "/api/admin/overview?days=30", "/api/admin/users?pageSize=50",
            "/api/admin/households?pageSize=50", "/api/admin/audit-logs?pageSize=50" };
        var users = await AdminTestKit.GetOk(admin, "/api/admin/users?pageSize=50");
        paths.AddRange(users.GetProperty("items").EnumerateArray().Select(user => $"/api/admin/users/{user.GetProperty("id")}"));
        var households = await AdminTestKit.GetOk(admin, "/api/admin/households?pageSize=50");
        paths.AddRange(households.GetProperty("items").EnumerateArray().Select(row => $"/api/admin/households/{row.GetProperty("id")}"));

        var responses = new List<JsonElement>();
        foreach (var path in paths)
            responses.Add(await AdminTestKit.GetOk(admin, path));
        AssertPrivate(scenario, [.. responses]);
        Assert.Equal(2, responses[4].GetProperty("total").GetInt64());
    }

    private static void AssertPrivate(Scenario scenario, params JsonElement[] responses)
    {
        foreach (var response in responses)
        {
            // Compare decoded text so escaped CJK characters cannot hide a match.
            var text = Decoded(response);
            foreach (var secret in scenario.Secrets.Append("U秘密line"))
                Assert.DoesNotContain(secret, text);
            Assert.DoesNotContain("tokenHash", text, StringComparison.OrdinalIgnoreCase);
        }
    }

    private static string Decoded(JsonElement element) => element.ValueKind switch
    {
        JsonValueKind.Object => string.Join("\n", element.EnumerateObject().Select(property => property.Name + "=" + Decoded(property.Value))),
        JsonValueKind.Array => string.Join("\n", element.EnumerateArray().Select(Decoded)),
        JsonValueKind.String => element.GetString()!,
        _ => element.GetRawText(),
    };

    private static string Hex(string token) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token)));

    private static string Base64(string token) => Convert.ToBase64String(SHA256.HashData(Encoding.UTF8.GetBytes(token)));

    private static string[] Emails(JsonElement page) =>
        page.GetProperty("items").EnumerateArray().Select(row => row.GetProperty("email").GetString()!).ToArray();

    private static string[] HouseholdNames(JsonElement page) =>
        page.GetProperty("items").EnumerateArray().Select(row => row.GetProperty("name").GetString()!).ToArray();

    private static (long, long, long, long) Counts(JsonElement row) => (row.GetProperty("householdCount").GetInt64(),
        row.GetProperty("activeSessionCount").GetInt64(), row.GetProperty("activeMcpTokenCount").GetInt64(),
        row.GetProperty("activeOAuthGrantCount").GetInt64());
}
