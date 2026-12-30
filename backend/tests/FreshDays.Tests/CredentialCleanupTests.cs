using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Npgsql;
using Xunit;

namespace FreshDays.Tests;

/// <summary>Retention of ended OAuth grant families, revoked personal MCP tokens and idle OAuth clients (30 days).</summary>
public class CredentialCleanupTests
{
    private static readonly TimeSpan Retention = TimeSpan.FromDays(30);
    private static readonly CredentialCleanupOptions Fast = new() { BatchPause = TimeSpan.Zero };

    [Fact]
    public async Task GrantFamiliesGoWholeOnlyThirtyDaysAfterTheirLastCredentialEnded()
    {
        await using var harness = await AdminTestKit.Harness();
        var (alice, household) = await Member(harness, "alice");
        var clientId = await OAuthTestKit.RegisterClient(harness);
        using var client = harness.Anonymous();

        // Revoked an hour in, after one rotation: a code, two access tokens and two refresh tokens.
        var revoked = await OAuthTestKit.Authorize(harness, alice, household, clientId);
        harness.Clock.Now = McpTestHarness.Start.AddMinutes(10);
        var rotated = await OAuthTestKit.Refresh(harness, revoked);
        var revokedGrant = await GrantOf(harness, revoked.AccessToken);
        harness.Clock.Now = McpTestHarness.Start.AddHours(1);
        Assert.Equal(HttpStatusCode.OK, await Revoke(client, rotated.RefreshToken, clientId));
        // A code that was never exchanged: its family ends when the code expires five minutes later.
        harness.Clock.Now = McpTestHarness.Start;
        await OAuthTestKit.Code(alice, clientId, household, OAuthTestKit.Pkce().Challenge);
        var abandonedGrant = await harness.Scalar<Guid>(
            "SELECT grant_id FROM oauth_authorization_codes WHERE used_at IS NULL");
        // Never revoked: ends when its refresh token expires, 30 days in.
        var expiring = await OAuthTestKit.Authorize(harness, alice, household, clientId);
        var expiringGrant = await GrantOf(harness, expiring.AccessToken);
        // Revoked two days in; its code expired five minutes after it was issued, which is when the family ended.
        harness.Clock.Now = McpTestHarness.Start.AddDays(2);
        (alice, _) = await Member(harness, "alice", household);
        var later = await OAuthTestKit.Authorize(harness, alice, household, clientId);
        var laterGrant = await GrantOf(harness, later.AccessToken);
        Assert.Equal(HttpStatusCode.OK, await Revoke(client, later.AccessToken, clientId));

        harness.Clock.Now = McpTestHarness.Start.AddHours(1) + Retention - TimeSpan.FromTicks(10);
        Assert.Equal(new CredentialCleanupResult(1, 1, 0, 0, 0, 0, 1, false), await Clean(harness));
        Assert.Equal(1L, await Rows(harness, revokedGrant, "oauth_authorization_codes"));
        Assert.Equal(0L, await Rows(harness, abandonedGrant, "oauth_authorization_codes"));

        harness.Clock.Now = McpTestHarness.Start.AddHours(1) + Retention;
        Assert.Equal(new CredentialCleanupResult(1, 1, 2, 2, 0, 0, 1, false), await Clean(harness));
        Assert.Equal(0L, await FamilyRowCount(harness, revokedGrant));
        Assert.Equal(3L, await FamilyRowCount(harness, expiringGrant));
        Assert.Equal(3L, await FamilyRowCount(harness, laterGrant));

        // Deleted credentials are unknown to every revocation path, exactly as tokens that never existed.
        (alice, _) = await Member(harness, "alice", household);
        Assert.Equal(HttpStatusCode.OK, await Revoke(client, rotated.RefreshToken, clientId));
        Assert.Equal(HttpStatusCode.NotFound, (await alice.DeleteAsync($"{OAuthTestKit.Grants(household)}/{revokedGrant}")).StatusCode);
        using var admin = await AdminTestKit.Admin(harness);
        Assert.Equal(HttpStatusCode.NotFound,
            await AdminTestKit.Status(admin, HttpMethod.Post, $"/api/admin/oauth-grants/{revokedGrant}/revoke"));
        Assert.Equal(HttpStatusCode.NotFound,
            await AdminTestKit.Status(admin, HttpMethod.Post, $"/api/admin/oauth-grants/{abandonedGrant}/revoke"));

        harness.Clock.Now = McpTestHarness.Start.AddDays(2).AddMinutes(5) + Retention - TimeSpan.FromTicks(10);
        Assert.Equal(new CredentialCleanupResult(0, 0, 0, 0, 0, 0, 0, false), await Clean(harness));
        harness.Clock.Now = McpTestHarness.Start.AddDays(2).AddMinutes(5) + Retention;
        Assert.Equal(new CredentialCleanupResult(1, 1, 1, 1, 0, 0, 1, false), await Clean(harness));
        Assert.Equal(0L, await FamilyRowCount(harness, laterGrant));
        Assert.Equal(3L, await FamilyRowCount(harness, expiringGrant));

        harness.Clock.Now = McpTestHarness.Start + Retention + Retention;
        Assert.Equal(new CredentialCleanupResult(1, 1, 1, 1, 0, 1, 2, false), await Clean(harness));
        Assert.Equal(0L, await harness.Scalar<long>("SELECT count(*) FROM oauth_clients"));
    }

    [Fact]
    public async Task ActiveFamiliesKeepEveryOldRowAndMembersAndAdminsSeeTheSameDataAfterCleanup()
    {
        await using var harness = await AdminTestKit.Harness();
        var (alice, home) = await Member(harness, "alice");
        var (bob, office) = await Member(harness, "bob");
        var aliceClient = await OAuthTestKit.RegisterClient(harness);

        // Alice keeps one authorization alive for 60 days by refreshing every 20 days and using it.
        var active = await OAuthTestKit.Authorize(harness, alice, home, aliceClient);
        var activeGrant = await GrantOf(harness, active.AccessToken);
        harness.Clock.Now = McpTestHarness.Start.AddMinutes(5);
        Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, active.AccessToken));
        foreach (var days in new[] { 20, 40, 60 })
        {
            harness.Clock.Now = McpTestHarness.Start.AddDays(days);
            active = await OAuthTestKit.Refresh(harness, active);
        }
        Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, active.AccessToken));

        // Bob's authorization and personal token ended long ago; his current token stays.
        harness.Clock.Now = McpTestHarness.Start;
        var ended = await OAuthTestKit.Authorize(harness, bob, office);
        var endedGrant = await GrantOf(harness, ended.AccessToken);
        var oldToken = await McpTestHarness.CreateToken(bob, office, "Old");
        using (var oldAgent = harness.Agent(oldToken.GetProperty("token").GetString()))
            await harness.Rpc(oldAgent, "tools/list");
        var currentToken = await McpTestHarness.CreateToken(bob, office, "Current");
        harness.Clock.Now = McpTestHarness.Start.AddDays(1);
        (bob, _) = await Member(harness, "bob", office);
        using var admin = await AdminTestKit.Admin(harness);
        await AdminTestKit.PostOk(admin, $"/api/admin/oauth-grants/{endedGrant}/revoke");
        await AdminTestKit.PostOk(admin, $"/api/admin/mcp-tokens/{oldToken.GetProperty("id").GetGuid()}/revoke");
        harness.Clock.Now = McpTestHarness.Start.AddDays(60);
        using (var currentAgent = harness.Agent(currentToken.GetProperty("token").GetString()))
            await harness.Rpc(currentAgent, "tools/list");

        (alice, _) = await Member(harness, "alice", home);
        (bob, _) = await Member(harness, "bob", office);
        using var viewer = await AdminTestKit.Admin(harness);
        var aliceId = await McpTestHarness.UserId(alice);
        var bobId = await McpTestHarness.UserId(bob);
        string[] views =
        [
            "/api/admin/overview?days=30", "/api/admin/overview?days=14", "/api/admin/users", "/api/admin/households",
            $"/api/admin/users/{aliceId}", $"/api/admin/users/{bobId}", $"/api/admin/households/{home}",
            $"/api/admin/households/{office}", "/api/admin/audit-logs",
        ];
        async Task<string[]> Snapshot() =>
        [
            .. await Task.WhenAll(views.Select(async path => (await AdminTestKit.GetOk(viewer, path)).GetRawText())),
            await alice.GetStringAsync(OAuthTestKit.Grants(home)), await bob.GetStringAsync(OAuthTestKit.Grants(office)),
            await alice.GetStringAsync(McpTestHarness.Tokens(home)), await bob.GetStringAsync(McpTestHarness.Tokens(office)),
        ];
        var before = await Snapshot();
        var activeRows = await FamilyRowCount(harness, activeGrant);
        Assert.Equal(9L, activeRows);

        Assert.Equal(new CredentialCleanupResult(1, 1, 1, 1, 1, 1, 3, false), await Clean(harness));

        Assert.Equal(before, await Snapshot());
        Assert.Equal(activeRows, await FamilyRowCount(harness, activeGrant));
        Assert.Equal(0L, await FamilyRowCount(harness, endedGrant));
        Assert.Equal(2L, await harness.Scalar<long>("SELECT count(*) FROM admin_audit_logs"));
        Assert.Equal(1L, await harness.Scalar<long>("SELECT count(*) FROM mcp_api_tokens"));
        var grant = Assert.Single((await alice.GetFromJsonAsync<JsonElement>(OAuthTestKit.Grants(home))).EnumerateArray());
        Assert.Equal(McpTestHarness.Start, grant.GetProperty("createdAt").GetDateTimeOffset());
        Assert.Equal(McpTestHarness.Start.AddDays(60), grant.GetProperty("lastUsedAt").GetDateTimeOffset());
        Assert.Equal(HttpStatusCode.OK, await OAuthTestKit.McpStatus(harness, active.AccessToken));
        await OAuthTestKit.Refresh(harness, active);
    }

    [Fact]
    public async Task PersonalTokensGoThirtyDaysAfterRevocationAndUnrevokedOnesStay()
    {
        await using var harness = await AdminTestKit.Harness();
        var (alice, household) = await Member(harness, "alice");
        var early = await McpTestHarness.CreateToken(alice, household, "Early");
        var kept = await McpTestHarness.CreateToken(alice, household, "Kept");
        var late = await McpTestHarness.CreateToken(alice, household, "Late");
        harness.Clock.Now = McpTestHarness.Start.AddDays(1);
        (alice, _) = await Member(harness, "alice", household);
        Assert.Equal(HttpStatusCode.NoContent, (await alice.DeleteAsync(TokenPath(household, early))).StatusCode);
        harness.Clock.Now = McpTestHarness.Start.AddDays(5);
        (alice, _) = await Member(harness, "alice", household);
        Assert.Equal(HttpStatusCode.NoContent, (await alice.DeleteAsync(TokenPath(household, late))).StatusCode);

        harness.Clock.Now = McpTestHarness.Start.AddDays(1) + Retention - TimeSpan.FromTicks(10);
        Assert.Equal(new CredentialCleanupResult(0, 0, 0, 0, 0, 0, 0, false), await Clean(harness));
        harness.Clock.Now = McpTestHarness.Start.AddDays(1) + Retention;
        Assert.Equal(new CredentialCleanupResult(0, 0, 0, 0, 1, 0, 1, false), await Clean(harness));

        Assert.Equal(["Kept", "Late"], (await harness.Scalar<string[]>("SELECT array_agg(name ORDER BY name) FROM mcp_api_tokens"))!);
        (alice, _) = await Member(harness, "alice", household);
        Assert.Equal(HttpStatusCode.NotFound, (await alice.DeleteAsync(TokenPath(household, early))).StatusCode);
        using var admin = await AdminTestKit.Admin(harness);
        Assert.Equal(HttpStatusCode.NotFound, await AdminTestKit.Status(admin, HttpMethod.Post,
            $"/api/admin/mcp-tokens/{early.GetProperty("id").GetGuid()}/revoke"));
        using var agent = harness.Agent(kept.GetProperty("token").GetString());
        await harness.Rpc(agent, "tools/list");
    }

    [Fact]
    public async Task ClientsGoThirtyDaysAfterRegistrationOnceNothingRefersToThem()
    {
        await using var harness = await McpTestHarness.Create();
        var (alice, household) = await Member(harness, "alice");
        var idle = await OAuthTestKit.RegisterClient(harness);
        var used = await OAuthTestKit.RegisterClient(harness);
        var emptied = await OAuthTestKit.RegisterClient(harness);
        var ended = await OAuthTestKit.Authorize(harness, alice, household, emptied);
        using var client = harness.Anonymous();
        Assert.Equal(HttpStatusCode.OK, await Revoke(client, ended.RefreshToken, emptied));
        harness.Clock.Now = McpTestHarness.Start.AddDays(1);
        var recent = await OAuthTestKit.RegisterClient(harness);
        harness.Clock.Now = McpTestHarness.Start.AddDays(20);
        (alice, _) = await Member(harness, "alice", household);
        await OAuthTestKit.Authorize(harness, alice, household, used);

        harness.Clock.Now = McpTestHarness.Start.AddMinutes(5) + Retention;
        Assert.Equal(new CredentialCleanupResult(1, 1, 1, 1, 0, 2, 2, false), await Clean(harness));

        Assert.Equal(new[] { recent, used }.Order(), (await harness.Scalar<string[]>("SELECT array_agg(client_id) FROM oauth_clients"))!.Order());
        (alice, _) = await Member(harness, "alice", household);
        var (_, challenge) = OAuthTestKit.Pkce();
        foreach (var gone in new[] { idle, emptied })
        {
            using var response = await alice.GetAsync(OAuthTestKit.ContextPath(OAuthTestKit.AuthorizeQuery(gone, challenge)));
            Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
            Assert.Equal("invalid_client", (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString());
        }
        await OAuthTestKit.Authorize(harness, alice, household, recent);
    }

    [Fact]
    public async Task LargeBacklogsAreDeletedInBatchesUpToARunLimitAndTheRestNextRun()
    {
        await using var harness = await McpTestHarness.Create();
        var (alice, household) = await Member(harness, "alice");
        var clientId = await OAuthTestKit.RegisterClient(harness);
        using var client = harness.Anonymous();
        for (var i = 0; i < 4; i++)
        {
            var tokens = await OAuthTestKit.Authorize(harness, alice, household, clientId);
            Assert.Equal(HttpStatusCode.OK, await Revoke(client, tokens.AccessToken, clientId));
            var token = await McpTestHarness.CreateToken(alice, household, $"Token {i}");
            Assert.Equal(HttpStatusCode.NoContent, (await alice.DeleteAsync(TokenPath(household, token))).StatusCode);
        }
        for (var i = 0; i < 3; i++)
            await OAuthTestKit.RegisterClient(harness);
        harness.Clock.Now = McpTestHarness.Start.AddMinutes(5) + Retention;
        // Clients have their own, smaller batch size and run limit.
        var options = new CredentialCleanupOptions
        {
            BatchSize = 2, MaxPerRun = 3, ClientBatchSize = 1, ClientMaxPerRun = 2, BatchPause = TimeSpan.FromMilliseconds(100),
        };

        var stopwatch = Stopwatch.StartNew();
        Assert.Equal(new CredentialCleanupResult(3, 3, 3, 3, 3, 2, 6, true), await Clean(harness, options));
        Assert.True(stopwatch.Elapsed >= TimeSpan.FromMilliseconds(500), $"Only {stopwatch.Elapsed} between six batches.");
        Assert.Equal(6L, await harness.Scalar<long>("""
            SELECT (SELECT count(*) FROM oauth_authorization_codes) + (SELECT count(*) FROM oauth_access_tokens)
                + (SELECT count(*) FROM oauth_refresh_tokens) + (SELECT count(*) FROM mcp_api_tokens)
                + (SELECT count(*) FROM oauth_clients)
            """));

        // The client left over and the one the last family emptied.
        Assert.Equal(new CredentialCleanupResult(1, 1, 1, 1, 1, 2, 4, false), await Clean(harness, options));
        Assert.Equal(new CredentialCleanupResult(0, 0, 0, 0, 0, 0, 0, false), await Clean(harness, options));
    }

    [Fact]
    public async Task AFamilyInUseIsSkippedUntilTheNextRun()
    {
        await using var harness = await McpTestHarness.Create();
        var (alice, household) = await Member(harness, "alice");
        var clientId = await OAuthTestKit.RegisterClient(harness);
        using var client = harness.Anonymous();
        var busy = await OAuthTestKit.Authorize(harness, alice, household, clientId);
        var idle = await OAuthTestKit.Authorize(harness, alice, household, clientId);
        foreach (var tokens in new[] { busy, idle })
            Assert.Equal(HttpStatusCode.OK, await Revoke(client, tokens.AccessToken, clientId));
        var busyGrant = await GrantOf(harness, busy.AccessToken);
        harness.Clock.Now = McpTestHarness.Start.AddMinutes(5) + Retention;

        await using (var holder = await Holder.Begin(harness))
        {
            // The lock every issuance and revocation of this grant takes first.
            await holder.Execute("SELECT pg_advisory_xact_lock(hashtextextended(@grant::text, 4901))", ("grant", busyGrant));
            // One family per batch, so the busy family's batch has nothing left to delete once its lock is refused.
            var oneByOne = Fast with { BatchSize = 1 };
            Assert.Equal(new CredentialCleanupResult(1, 1, 1, 1, 0, 0, 2, false),
                await Clean(harness, oneByOne).WaitAsync(Timeout));
            Assert.Equal(3L, await FamilyRowCount(harness, busyGrant));
        }

        Assert.Equal(new CredentialCleanupResult(1, 1, 1, 1, 0, 1, 2, false), await Clean(harness));
        Assert.Equal(0L, await FamilyRowCount(harness, busyGrant));
    }

    [Fact]
    public async Task AnAuthorizationBeingIssuedForAnIdleClientIsNeverDeletedWithIt()
    {
        await using var harness = await McpTestHarness.Create();
        var (alice, household) = await Member(harness, "alice");
        var clientId = await OAuthTestKit.RegisterClient(harness);
        var userId = await McpTestHarness.UserId(alice);
        harness.Clock.Now = McpTestHarness.Start + Retention;
        var grant = Guid.NewGuid();

        await using (var issuing = await Holder.Begin(harness))
        {
            // An uncommitted code holds the client row the way an in-flight approval does.
            await issuing.Execute("""
                INSERT INTO oauth_authorization_codes (code_hash, grant_id, client_id, household_id, user_id, redirect_uri,
                    code_challenge, code_challenge_method, created_at, expires_at)
                VALUES ('\x01', @grant, @client, @household, @user, 'http://127.0.0.1/cb', 'challenge', 'S256', @now,
                    @now + interval '5 minutes');
                """, ("grant", grant), ("client", clientId), ("household", household), ("user", userId),
                ("now", harness.Clock.Now));
            Assert.Equal(new CredentialCleanupResult(0, 0, 0, 0, 0, 0, 1, false), await Clean(harness).WaitAsync(Timeout));
            await issuing.Commit();
        }

        Assert.Equal(1L, await harness.Scalar<long>("SELECT count(*) FROM oauth_authorization_codes WHERE grant_id = @grant",
            ("grant", grant)));
        Assert.Equal(new CredentialCleanupResult(0, 0, 0, 0, 0, 0, 0, false), await Clean(harness));
        Assert.Equal(1L, await harness.Scalar<long>("SELECT count(*) FROM oauth_clients"));
    }

    [Fact]
    public async Task AnApprovalWaitingOnAClientBeingDeletedReportsAnUnknownClient()
    {
        await using var harness = await McpTestHarness.Create();
        var (alice, household) = await Member(harness, "alice");
        var clientId = await OAuthTestKit.RegisterClient(harness);
        var (_, challenge) = OAuthTestKit.Pkce();

        await using (var cleanup = await Holder.Begin(harness))
        {
            // What the cleanup transaction holds between deleting an idle client and committing.
            await cleanup.Execute("DELETE FROM oauth_clients WHERE client_id = @client", ("client", clientId));
            var approving = OAuthTestKit.Decide(alice, OAuthTestKit.AuthorizeQuery(clientId, challenge), true, household);
            await cleanup.WaitUntilBlocking();
            await cleanup.Commit();

            using var approval = await approving.WaitAsync(Timeout);
            Assert.Equal(HttpStatusCode.BadRequest, approval.StatusCode);
            var body = await approval.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal("invalid_client", body.GetProperty("error").GetString());
            Assert.Equal(JsonValueKind.Null, body.GetProperty("redirectTo").ValueKind);
        }
        Assert.Equal(0L, await harness.Scalar<long>("SELECT count(*) FROM oauth_authorization_codes"));
    }

    [Fact]
    public async Task DeletingAHouseholdWhileCleanupDeletesItsEndedFamiliesNeitherDeadlocksNorFails()
    {
        await using var harness = await McpTestHarness.Create();
        // The owner, Alice, is whichever user sorts first, so the household's deletion cascades into her membership
        // before Bob's whether it scans memberships in key or in storage order.
        var ((aliceName, alice), (bobName, bob)) = await Ordered(harness, "alice", "bob");
        var household = await McpTestHarness.CreateHousehold(alice, "home");
        await McpTestHarness.Join(alice, bob, household, $"{bobName}@gmail.com");
        var clientId = await OAuthTestKit.RegisterClient(harness);
        using var client = harness.Anonymous();
        // Bob's ended family is stored before Alice's and gets a grant id that comes before hers in sort order and in
        // PostgreSQL's hash order, so cleanup reaches Bob's code first whichever way it scans the codes.
        foreach (var (member, grant) in new[] { (bob, "00000001"), (alice, "00000005") })
        {
            var ended = await OAuthTestKit.Authorize(harness, member, household, clientId);
            Assert.Equal(HttpStatusCode.OK, await Revoke(client, ended.AccessToken, clientId));
            await harness.Scalar<object>("""
                UPDATE oauth_authorization_codes SET grant_id = @ordered WHERE grant_id = @grant;
                UPDATE oauth_access_tokens SET grant_id = @ordered WHERE grant_id = @grant;
                UPDATE oauth_refresh_tokens SET grant_id = @ordered WHERE grant_id = @grant;
                """, ("grant", await GrantOf(harness, ended.AccessToken)),
                ("ordered", new Guid($"{grant}-0000-0000-0000-000000000000")));
        }
        harness.Clock.Now = McpTestHarness.Start.AddMinutes(5) + Retention;
        alice = await harness.Browser(aliceName);
        var live = await OAuthTestKit.Authorize(harness, alice, household, clientId);

        await using (var holder = await Holder.Begin(harness))
        {
            // A request holding Alice's live refresh token pauses the cascade between her credentials and Bob's.
            await holder.Execute("""
                SELECT 1 FROM oauth_refresh_tokens WHERE token_hash = sha256(convert_to(@token, 'UTF8')) FOR UPDATE;
                """, ("token", live.RefreshToken));
            var deleting = alice.DeleteAsync($"/api/households/{household}?confirm=true");
            await holder.WaitUntilBlocking();
            var cleaning = await CleanUntilFinishedOrWaiting(harness);
            await holder.Commit();

            using var deleted = await deleting.WaitAsync(Timeout);
            Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
            // Both memberships were being deleted, so their families were left to the cascade.
            Assert.Equal(new CredentialCleanupResult(0, 0, 0, 0, 0, 0, 1, false), await cleaning.WaitAsync(Timeout));
        }

        Assert.Equal(0L, await harness.Scalar<long>("""
            SELECT (SELECT count(*) FROM oauth_authorization_codes) + (SELECT count(*) FROM oauth_access_tokens)
                + (SELECT count(*) FROM oauth_refresh_tokens)
            """));
        Assert.Equal(new CredentialCleanupResult(0, 0, 0, 0, 0, 1, 1, false), await Clean(harness));
    }

    [Fact]
    public async Task DeletingAnAccountWhileCleanupDeletesItsRevokedPersonalTokensNeitherDeadlocksNorFails()
    {
        await using var harness = await McpTestHarness.Create();
        var (alice, first) = await Member(harness, "alice");
        var (carol, second) = await Member(harness, "carol");
        var bob = await harness.Browser("bob");
        // Bob joins the household that sorts first first, so the account's deletion cascades into that membership
        // ("home") before the other one ("office") whether it scans memberships in key or in storage order.
        var ((homeOwner, home), (officeOwner, office)) = string.CompareOrdinal(first.ToString(), second.ToString()) < 0
            ? ((alice, first), (carol, second)) : ((carol, second), (alice, first));
        await McpTestHarness.Join(homeOwner, bob, home, "bob@gmail.com");
        await McpTestHarness.Join(officeOwner, bob, office, "bob@gmail.com");
        var bobId = await McpTestHarness.UserId(bob);
        // Bob's revoked office token is stored first and has the lower id, so cleanup reaches it before his home token.
        foreach (var (id, household) in new[] { (new Guid("00000000-0000-0000-0000-000000000001"), office),
                     (new Guid("ffffffff-ffff-ffff-ffff-ffffffffffff"), home) })
            await harness.Scalar<object>("""
                INSERT INTO mcp_api_tokens (id, token_hash, token_prefix, name, household_id, user_id, created_at, revoked_at)
                VALUES (@id, sha256(convert_to(@id::text, 'UTF8')), 'fd_mcp_', 'Old', @household, @user, @start, @start);
                """, ("id", id), ("household", household), ("user", bobId), ("start", McpTestHarness.Start));
        harness.Clock.Now = McpTestHarness.Start + Retention;
        bob = await harness.Browser("bob");
        await OAuthTestKit.Authorize(harness, bob, home);

        await using (var holder = await Holder.Begin(harness))
        {
            // A request holding Bob's home authorization code pauses the cascade between his two memberships.
            await holder.Execute("SELECT 1 FROM oauth_authorization_codes WHERE household_id = @home FOR UPDATE;",
                ("home", home));
            var deleting = bob.DeleteAsync("/api/auth/account?confirm=true");
            await holder.WaitUntilBlocking();
            var cleaning = await CleanUntilFinishedOrWaiting(harness);
            await holder.Commit();

            using var deleted = await deleting.WaitAsync(Timeout);
            Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
            Assert.Equal(new CredentialCleanupResult(0, 0, 0, 0, 0, 0, 1, false), await cleaning.WaitAsync(Timeout));
        }

        Assert.Equal(0L, await harness.Scalar<long>("SELECT count(*) FROM mcp_api_tokens"));
        Assert.Equal(new CredentialCleanupResult(0, 0, 0, 0, 0, 0, 0, false), await Clean(harness));
    }

    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(15);

    /// <summary>Signs in two users and returns them in the order PostgreSQL sorts their ids.</summary>
    private static async Task<((string Subject, HttpClient Browser) First, (string Subject, HttpClient Browser) Second)>
        Ordered(McpTestHarness harness, string one, string other)
    {
        (string, HttpClient) a = (one, await harness.Browser(one)), b = (other, await harness.Browser(other));
        var ordered = string.CompareOrdinal((await McpTestHarness.UserId(a.Item2)).ToString(),
            (await McpTestHarness.UserId(b.Item2)).ToString()) < 0;
        return ordered ? (a, b) : (b, a);
    }

    /// <summary>
    /// Starts a cleanup run and returns it once it has finished or one of its own connections is waiting for a lock.
    /// The run's connections carry an application name of their own, so only they are watched: the test databases are
    /// schemas of one PostgreSQL cluster, and pg_stat_activity also lists every other test's (blocked) backends.
    /// </summary>
    private static async Task<Task<CredentialCleanupResult>> CleanUntilFinishedOrWaiting(McpTestHarness harness)
    {
        var name = $"cleanup-{Guid.NewGuid():N}";
        var cleaning = Clean(harness, applicationName: name);
        var deadline = DateTime.UtcNow + Timeout;
        while (!cleaning.IsCompleted && !await harness.Scalar<bool>("""
                   SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                       WHERE application_name = @name AND cardinality(pg_blocking_pids(pid)) > 0);
                   """, ("name", name)))
        {
            Assert.True(DateTime.UtcNow < deadline, "Cleanup neither finished nor waited.");
            await Task.Delay(20);
        }
        return cleaning;
    }

    private static async Task<CredentialCleanupResult> Clean(McpTestHarness harness,
        CredentialCleanupOptions? options = null, string? applicationName = null)
    {
        var connection = new NpgsqlConnectionStringBuilder(harness.ConnectionString) { ApplicationName = applicationName };
        await using var source = NpgsqlDataSource.Create(connection.ConnectionString);
        return await new CredentialCleanup(source, harness.Clock, options ?? Fast).Run(CancellationToken.None);
    }

    /// <summary>Signs in (again, after the clock moved past the session lifetime) and creates or reuses a household.</summary>
    private static async Task<(HttpClient Browser, Guid Household)> Member(McpTestHarness harness, string subject,
        Guid? household = null)
    {
        var browser = await harness.Browser(subject);
        return (browser, household ?? await McpTestHarness.CreateHousehold(browser, subject + "'s home"));
    }

    private static Task<Guid> GrantOf(McpTestHarness harness, string accessToken) => harness.Scalar<Guid>(
        "SELECT grant_id FROM oauth_access_tokens WHERE token_hash = sha256(convert_to(@token, 'UTF8'))",
        ("token", accessToken));

    private static Task<long> Rows(McpTestHarness harness, Guid grant, string table) =>
        harness.Scalar<long>($"SELECT count(*) FROM {table} WHERE grant_id = @grant", ("grant", grant));

    private static async Task<long> FamilyRowCount(McpTestHarness harness, Guid grant) =>
        await Rows(harness, grant, "oauth_authorization_codes") + await Rows(harness, grant, "oauth_access_tokens") +
        await Rows(harness, grant, "oauth_refresh_tokens");

    private static string TokenPath(Guid household, JsonElement token) =>
        $"{McpTestHarness.Tokens(household)}/{token.GetProperty("id").GetGuid()}";

    private static async Task<HttpStatusCode> Revoke(HttpClient client, string token, string clientId)
    {
        using var content = new FormUrlEncodedContent([new("token", token), new("client_id", clientId)]);
        using var response = await client.PostAsync("/oauth/revoke", content);
        return response.StatusCode;
    }

    /// <summary>An open transaction on its own connection, standing in for a concurrent request.</summary>
    private sealed class Holder : IAsyncDisposable
    {
        private readonly McpTestHarness harness;
        private readonly NpgsqlConnection connection;
        private readonly NpgsqlTransaction transaction;
        private readonly int pid;

        private Holder(McpTestHarness harness, NpgsqlConnection connection, NpgsqlTransaction transaction, int pid) =>
            (this.harness, this.connection, this.transaction, this.pid) = (harness, connection, transaction, pid);

        public static async Task<Holder> Begin(McpTestHarness harness)
        {
            var connection = new NpgsqlConnection(harness.ConnectionString);
            await connection.OpenAsync();
            var transaction = await connection.BeginTransactionAsync();
            await using var command = new NpgsqlCommand("SELECT pg_backend_pid()", connection, transaction);
            return new Holder(harness, connection, transaction, (int)(await command.ExecuteScalarAsync())!);
        }

        public async Task Execute(string sql, params (string Name, object Value)[] parameters)
        {
            await using var command = new NpgsqlCommand(sql, connection, transaction);
            foreach (var (name, value) in parameters)
                command.Parameters.AddWithValue(name, value);
            await command.ExecuteNonQueryAsync();
        }

        public Task Commit() => transaction.CommitAsync();

        /// <summary>Waits until another backend is blocked by this transaction.</summary>
        public async Task WaitUntilBlocking()
        {
            var deadline = DateTime.UtcNow + Timeout;
            while (await harness.Scalar<int?>("SELECT pid FROM pg_stat_activity WHERE @blocker = ANY(pg_blocking_pids(pid)) LIMIT 1",
                       ("blocker", pid)) is null)
            {
                Assert.True(DateTime.UtcNow < deadline, "No backend became blocked.");
                await Task.Delay(20);
            }
        }

        public async ValueTask DisposeAsync()
        {
            await transaction.DisposeAsync();
            await connection.DisposeAsync();
        }
    }
}
