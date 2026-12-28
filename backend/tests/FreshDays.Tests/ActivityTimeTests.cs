using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace FreshDays.Tests;

/// <summary>Creation and activity times written for the admin dashboard by every write path.</summary>
public class ActivityTimeTests
{
    private static readonly DateTimeOffset Start = McpTestHarness.Start;

    [Fact]
    public async Task SignInRecordsCreationAndSessionActivityIsWrittenAtMostEveryFiveMinutes()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("alice");
        const string user = "SELECT {0} FROM users WHERE google_sub = 'alice'";
        async Task<DateTimeOffset?> Column(string column) => await AdminTestKit.Time(harness, string.Format(user, column));
        Assert.Equal(Start, await Column("created_at"));
        Assert.Equal(Start, await Column("last_active_at"));

        harness.Clock.Now = Start.AddMinutes(4);
        await browser.GetFromJsonAsync<JsonElement>("/api/auth/session");
        Assert.Equal(Start, await Column("last_active_at"));
        harness.Clock.Now = Start.AddMinutes(5);
        await browser.GetFromJsonAsync<JsonElement>("/api/households");
        Assert.Equal(Start, await Column("last_active_at"));
        harness.Clock.Now = Start.AddMinutes(5).AddSeconds(1);
        await browser.GetFromJsonAsync<JsonElement>("/api/households");
        Assert.Equal(Start.AddMinutes(5).AddSeconds(1), await Column("last_active_at"));

        // A user from before migration 10 starts recording on the next request.
        await harness.Scalar<object>("UPDATE users SET last_active_at = NULL");
        harness.Clock.Now = Start.AddMinutes(6);
        await browser.GetFromJsonAsync<JsonElement>("/api/households");
        Assert.Equal(Start.AddMinutes(6), await Column("last_active_at"));

        // Signing in again always records the time and keeps the creation time; an expired session records nothing.
        harness.Clock.Now = Start.AddMinutes(7);
        using var again = await harness.Browser("alice");
        Assert.Equal(Start, await Column("created_at"));
        Assert.Equal(Start.AddMinutes(7), await Column("last_active_at"));
        harness.Clock.Now = Start.AddDays(8);
        Assert.Equal(HttpStatusCode.Unauthorized, (await browser.GetAsync("/api/households")).StatusCode);
        Assert.Equal(Start.AddMinutes(7), await Column("last_active_at"));
    }

    [Fact]
    public async Task ASignInOrSessionReadThatCommitsAfterANewerOneDoesNotMoveUserActivityBack()
    {
        await using var harness = await McpTestHarness.Create();
        using var first = await harness.Browser("alice");
        const string activity = "SELECT last_active_at FROM users WHERE google_sub = 'alice'";

        // A concurrent sign-in or session read took its time later, but committed first.
        await harness.Scalar<object>("UPDATE users SET last_active_at = @later WHERE google_sub = 'alice'",
            ("later", Start.AddHours(1)));
        harness.Clock.Now = Start.AddMinutes(10);
        using var second = await harness.Browser("alice");
        Assert.Equal(Start.AddHours(1), await AdminTestKit.Time(harness, activity));
        await first.GetFromJsonAsync<JsonElement>("/api/households");
        Assert.Equal(Start.AddHours(1), await AdminTestKit.Time(harness, activity));

        // A user from before migration 10 records the sign-in time.
        await harness.Scalar<object>("UPDATE users SET last_active_at = NULL WHERE google_sub = 'alice'");
        harness.Clock.Now = Start.AddMinutes(20);
        using var third = await harness.Browser("alice");
        Assert.Equal(Start.AddMinutes(20), await AdminTestKit.Time(harness, activity));
    }

    [Fact]
    public async Task HouseholdsMembershipsInvitationsAndLineBindingsRecordWhenTheyStart()
    {
        await using var harness = await McpTestHarness.Create();
        using var owner = await harness.Browser("owner");
        using var member = await harness.Browser("member");
        var household = await McpTestHarness.CreateHousehold(owner, "Home");
        Assert.Equal(Start, await AdminTestKit.Time(harness, "SELECT created_at FROM households WHERE id = @id", ("id", household)));
        Assert.Null(await AdminTestKit.Time(harness, "SELECT last_active_at FROM households WHERE id = @id", ("id", household)));
        Assert.Equal(Start, await AdminTestKit.Time(harness, "SELECT joined_at FROM household_members WHERE role = 'owner'"));

        harness.Clock.Now = Start.AddHours(1);
        var token = (await AdminTestKit.Invite(owner, household, "member@gmail.com")).GetProperty("token").GetString();
        Assert.Equal(Start.AddHours(1), await AdminTestKit.Time(harness, "SELECT created_at FROM household_invitations"));
        harness.Clock.Now = Start.AddHours(2);
        using (var redeemed = await member.PostAsJsonAsync("/api/households/invitations/redeem", new { token }))
            Assert.Equal(HttpStatusCode.Created, redeemed.StatusCode);
        Assert.Equal(Start.AddHours(2), await AdminTestKit.Time(harness, "SELECT joined_at FROM household_members WHERE role = 'member'"));

        var lines = harness.Factory.Services.GetRequiredService<LineHouseholdStore>();
        async Task<bool> Bind(HttpClient browser)
        {
            using var response = await browser.PostAsync($"/api/households/{household}/line-binding", null);
            var command = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("command").GetString()!;
            return await lines.Bind("U-line", command["綁定 ".Length..], CancellationToken.None);
        }
        harness.Clock.Now = Start.AddHours(3);
        Assert.True(await Bind(owner));
        Assert.Equal(Start.AddHours(3), await AdminTestKit.Time(harness, "SELECT bound_at FROM line_bindings"));
        harness.Clock.Now = Start.AddHours(4);
        Assert.True(await Bind(member));
        Assert.Equal(Start.AddHours(4), await AdminTestKit.Time(harness, "SELECT bound_at FROM line_bindings"));
    }

    [Fact]
    public async Task ClaimingTheLegacyHouseholdRecordsWhenTheOwnerJoined()
    {
        await using var harness = await McpTestHarness.Create();
        using var owner = await harness.Browser("owner");
        using (var claimed = await owner.PostAsync("/api/households/legacy/claim", null))
            Assert.Equal(HttpStatusCode.Created, claimed.StatusCode);
        Assert.Equal(Start, await AdminTestKit.Time(harness, "SELECT joined_at FROM household_members"));
        Assert.Null(await AdminTestKit.Time(harness, "SELECT created_at FROM households"));
    }

    [Fact]
    public async Task AWriteThatCommitsAfterANewerOneDoesNotMoveHouseholdActivityBack()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        const string activity = "SELECT last_active_at FROM households WHERE id = @id";

        // A concurrent request took its time later, but committed first.
        await harness.Scalar<object>("UPDATE households SET last_active_at = @later WHERE id = @id",
            ("later", Start.AddHours(1)), ("id", household));
        harness.Clock.Now = Start.AddMinutes(1);
        var milk = await AdminTestKit.AddInventory(browser, household, new { name = "Milk" });
        await AdminTestKit.AddShopping(browser, household, "Rice");
        Assert.Equal(Start.AddMinutes(1), await AdminTestKit.Time(harness,
            "SELECT updated_at FROM inventory_items WHERE id = @id", ("id", milk.GetProperty("id").GetString()!)));
        Assert.Equal(Start.AddHours(1), await AdminTestKit.Time(harness, activity, ("id", household)));

        // A newer write still moves it forward.
        harness.Clock.Now = Start.AddHours(2);
        await AdminTestKit.AddShopping(browser, household, "Egg");
        Assert.Equal(Start.AddHours(2), await AdminTestKit.Time(harness, activity, ("id", household)));
    }

    [Fact]
    public async Task InventoryWritesStampTheItemAndTheHouseholdOnlyWhenTheyChangeSomething()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var path = $"/api/households/{household}/inventory";

        harness.Clock.Now = Start.AddMinutes(1);
        var milk = await AdminTestKit.AddInventory(browser, household, new { name = "Milk" });
        var id = milk.GetProperty("id").GetString()!;
        Assert.Equal((Start.AddMinutes(1), Start.AddMinutes(1), Start.AddMinutes(1)), await Times(harness, "inventory_items", id));

        harness.Clock.Now = Start.AddMinutes(2);
        using (var updated = await browser.PutAsJsonAsync($"{path}/item?id={id}", new { name = "Milk", version = 1 }))
            Assert.Equal(HttpStatusCode.OK, updated.StatusCode);
        Assert.Equal((Start.AddMinutes(1), Start.AddMinutes(2), Start.AddMinutes(2)), await Times(harness, "inventory_items", id));

        harness.Clock.Now = Start.AddMinutes(3);
        using (var stale = await browser.PutAsJsonAsync($"{path}/item?id={id}", new { name = "Milk", version = 1 }))
            Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
        using (var stale = await browser.DeleteAsync($"{path}/item?id={id}&version=1"))
            Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
        Assert.Equal((Start.AddMinutes(1), Start.AddMinutes(2), Start.AddMinutes(2)), await Times(harness, "inventory_items", id));

        harness.Clock.Now = Start.AddMinutes(4);
        using (var deleted = await browser.DeleteAsync($"{path}/item?id={id}&version=2"))
            Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        Assert.Equal(Start.AddMinutes(4), await HouseholdActivity(harness));
    }

    [Fact]
    public async Task ShoppingWritesAndConversionStampTheItemAndTheHouseholdOnlyWhenTheyChangeSomething()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var path = $"/api/households/{household}/shopping";

        harness.Clock.Now = Start.AddMinutes(1);
        var rice = (await AdminTestKit.AddShopping(browser, household, "Rice")).GetProperty("id").GetString()!;
        var salt = (await AdminTestKit.AddShopping(browser, household, "Salt")).GetProperty("id").GetString()!;
        Assert.Equal((Start.AddMinutes(1), Start.AddMinutes(1), Start.AddMinutes(1)), await Times(harness, "shopping_items", rice));

        harness.Clock.Now = Start.AddMinutes(2);
        using (var bought = await browser.PutAsJsonAsync($"{path}/item?id={rice}", new { name = "Rice", completed = true, version = 1 }))
            Assert.Equal(HttpStatusCode.OK, bought.StatusCode);
        Assert.Equal((Start.AddMinutes(1), Start.AddMinutes(2), Start.AddMinutes(2)), await Times(harness, "shopping_items", rice));

        harness.Clock.Now = Start.AddMinutes(3);
        using (var stale = await browser.PutAsJsonAsync($"{path}/item?id={rice}", new { name = "Rice", completed = false, version = 1 }))
            Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
        using (var stale = await browser.DeleteAsync($"{path}/item?id={salt}&version=9"))
            Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
        Assert.Equal(Start.AddMinutes(2), await HouseholdActivity(harness));

        harness.Clock.Now = Start.AddMinutes(4);
        using (var deleted = await browser.DeleteAsync($"{path}/item?id={salt}&version=1"))
            Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        Assert.Equal(Start.AddMinutes(4), await HouseholdActivity(harness));

        harness.Clock.Now = Start.AddMinutes(5);
        using (var converted = await browser.PostAsJsonAsync($"{path}/convert-to-inventory",
                   new { items = new[] { new { shoppingItemId = rice, shoppingItemVersion = 2 } } }))
            Assert.Equal(HttpStatusCode.OK, converted.StatusCode);
        var created = await harness.Scalar<string>("SELECT id FROM inventory_items");
        Assert.Equal((Start.AddMinutes(5), Start.AddMinutes(5), Start.AddMinutes(5)), await Times(harness, "inventory_items", created!));
    }

    [Fact]
    public async Task McpToolsStampItemsAndTheHousehold()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var agent = await harness.Agent(browser, household);

        harness.Clock.Now = Start.AddMinutes(1);
        var egg = (await harness.Call(agent, "add_inventory_item", new { name = "Egg", quantity = 6 })).GetProperty("id").GetString()!;
        Assert.Equal((Start.AddMinutes(1), Start.AddMinutes(1), Start.AddMinutes(1)), await Times(harness, "inventory_items", egg));
        harness.Clock.Now = Start.AddMinutes(2);
        await harness.Call(agent, "update_inventory_item", new { id = egg, version = 1, unit = "顆" });
        Assert.Equal((Start.AddMinutes(1), Start.AddMinutes(2), Start.AddMinutes(2)), await Times(harness, "inventory_items", egg));
        harness.Clock.Now = Start.AddMinutes(3);
        await harness.Call(agent, "consume_inventory_item", new { id = egg, quantity = 2 });
        Assert.Equal((Start.AddMinutes(1), Start.AddMinutes(3), Start.AddMinutes(3)), await Times(harness, "inventory_items", egg));

        harness.Clock.Now = Start.AddMinutes(4);
        var tea = (await harness.Call(agent, "add_shopping_item", new { name = "Tea" })).GetProperty("id").GetString()!;
        Assert.Equal((Start.AddMinutes(4), Start.AddMinutes(4), Start.AddMinutes(4)), await Times(harness, "shopping_items", tea));
        harness.Clock.Now = Start.AddMinutes(5);
        await harness.Call(agent, "toggle_shopping_item", new { id = tea });
        Assert.Equal((Start.AddMinutes(4), Start.AddMinutes(5), Start.AddMinutes(5)), await Times(harness, "shopping_items", tea));
        harness.Clock.Now = Start.AddMinutes(6);
        await harness.Call(agent, "convert_shopping_to_inventory", new { items = new[] { new { shoppingItemId = tea } } });
        Assert.Equal(Start.AddMinutes(6), await HouseholdActivity(harness));
    }

    [Fact]
    public async Task ReplacingPhaseOneListsKeepsTimesOfUnchangedItems()
    {
        await using var database = new PostgresTestDatabase();
        await database.Initialize();
        var clock = new McpTestHarness.ManualTime(Start);
        await using var phaseOne = database.CreateFactory();
        await using var factory = phaseOne.WithWebHostBuilder(builder =>
            builder.ConfigureTestServices(services => services.AddSingleton<TimeProvider>(clock)));
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Add("x-household-code", "test-code");
        await using var harness = new Reader(database);

        async Task Put(string list, string json)
        {
            using var body = new StringContent(json);
            using var response = await client.PutAsync($"/api/{list}", body);
            Assert.Equal(HttpStatusCode.NoContent, response.StatusCode);
        }

        await Put("inventory", """[{"id":"a","name":"Milk","expiresAt":"2027-01-01"},{"id":"b","name":"Egg"}]""");
        await Put("shopping", """[{"id":"s","name":"Rice","completed":false}]""");
        Assert.Equal(Start, await harness.Time("SELECT last_active_at FROM households"));
        Assert.Equal("a:1:1,b:1:1", await harness.Text("inventory_items", Start));

        // The same list again, even reordered, changes no times.
        clock.Now = Start.AddMinutes(1);
        await Put("inventory", """[{"id":"b","name":"Egg"},{"id":"a","name":"Milk","expiresAt":"2027-01-01"}]""");
        await Put("shopping", """[{"id":"s","name":"Rice","completed":false}]""");
        Assert.Equal(Start, await harness.Time("SELECT last_active_at FROM households"));
        Assert.Equal("a:1:1,b:1:1", await harness.Text("inventory_items", Start));

        // An edited value, name or extra field updates only that item.
        clock.Now = Start.AddMinutes(2);
        await Put("inventory", """[{"id":"a","name":"Milk","expiresAt":"2027-01-02"},{"id":"b","name":"Egg"}]""");
        Assert.Equal("a:1:0,b:1:1", await harness.Text("inventory_items", Start));
        Assert.Equal(Start.AddMinutes(2), await harness.Time("SELECT updated_at FROM inventory_items WHERE id = 'a'"));
        Assert.Equal(Start.AddMinutes(2), await harness.Time("SELECT last_active_at FROM households"));
        clock.Now = Start.AddMinutes(3);
        await Put("shopping", """[{"id":"s","name":"Rice","completed":true}]""");
        Assert.Equal(Start.AddMinutes(3), await harness.Time("SELECT updated_at FROM shopping_items"));

        // Removing an item records activity on the household.
        clock.Now = Start.AddMinutes(4);
        await Put("inventory", """[{"id":"b","name":"Egg"}]""");
        Assert.Equal(Start.AddMinutes(4), await harness.Time("SELECT last_active_at FROM households"));
        Assert.Equal("b:1:1", await harness.Text("inventory_items", Start));
        clock.Now = Start.AddMinutes(5);
        await Put("inventory", "[]");
        Assert.Equal(Start.AddMinutes(5), await harness.Time("SELECT last_active_at FROM households"));

        // A replacement whose time is older than activity recorded meanwhile does not move it back.
        Assert.Equal(Start.AddHours(1).AddMinutes(5), await harness.Time(
            "UPDATE households SET last_active_at = last_active_at + interval '1 hour' RETURNING last_active_at"));
        clock.Now = Start.AddMinutes(6);
        await Put("shopping", "[]");
        Assert.Equal(Start.AddHours(1).AddMinutes(5), await harness.Time("SELECT last_active_at FROM households"));
    }

    private static async Task<(DateTimeOffset?, DateTimeOffset?, DateTimeOffset?)> Times(McpTestHarness harness, string table,
        string id) =>
        (await AdminTestKit.Time(harness, $"SELECT created_at FROM {table} WHERE id = @id", ("id", id)),
         await AdminTestKit.Time(harness, $"SELECT updated_at FROM {table} WHERE id = @id", ("id", id)),
         await HouseholdActivity(harness));

    private static Task<DateTimeOffset?> HouseholdActivity(McpTestHarness harness) =>
        AdminTestKit.Time(harness, "SELECT last_active_at FROM households WHERE id <> @legacy",
            ("legacy", PostgresStore.LegacyHouseholdId));

    /// <summary>Reads a phase one database directly.</summary>
    private sealed class Reader(PostgresTestDatabase database) : IAsyncDisposable
    {
        private readonly Npgsql.NpgsqlDataSource source = Npgsql.NpgsqlDataSource.Create(database.IsolatedConnectionString);

        public async Task<DateTimeOffset?> Time(string sql)
        {
            await using var command = source.CreateCommand(sql);
            return await command.ExecuteScalarAsync() is DateTime time ? new DateTimeOffset(time) : null;
        }

        /// <summary>Each row as <c>id:created_at = start:updated_at = start</c> (1 or 0).</summary>
        public async Task<string> Text(string table, DateTimeOffset start)
        {
            await using var command = source.CreateCommand($"""
                SELECT string_agg(id || ':' || (created_at = @start)::int || ':' || (updated_at = @start)::int, ',' ORDER BY id)
                FROM {table};
                """);
            command.Parameters.AddWithValue("start", start);
            return (string)(await command.ExecuteScalarAsync())!;
        }

        public ValueTask DisposeAsync() => source.DisposeAsync();
    }
}
