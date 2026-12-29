using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Metadata;
using Microsoft.AspNetCore.Routing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using ModelContextProtocol;
using Npgsql;
using Xunit;

namespace FreshDays.Tests;

public class McpServerTests
{
    [Fact]
    public async Task AgentsInitializeAndSeeExactlyTheTenDailyTools()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var agent = await harness.Agent(browser, household);

        var initialized = await harness.Rpc(agent, "initialize", new
        {
            protocolVersion = "2025-11-25",
            capabilities = new { },
            clientInfo = new { name = "test-agent", version = "1.0" },
        });
        Assert.True(initialized.GetProperty("capabilities").TryGetProperty("tools", out _));

        var tools = (await harness.Rpc(agent, "tools/list")).GetProperty("tools").EnumerateArray().ToArray();
        Assert.Equal(
            ["add_inventory_item", "add_shopping_item", "consume_inventory_item", "convert_shopping_to_inventory",
             "list_expiring_items", "list_inventory", "list_shopping_items", "suggest_inventory_defaults",
             "toggle_shopping_item", "update_inventory_item"],
            tools.Select(tool => tool.GetProperty("name").GetString()).Order());
        foreach (var tool in tools)
        {
            Assert.False(string.IsNullOrWhiteSpace(tool.GetProperty("description").GetString()));
            var schema = tool.GetProperty("inputSchema");
            Assert.False(schema.TryGetProperty("properties", out var properties) && properties.TryGetProperty("householdId", out _));
        }
    }

    [Fact]
    public async Task MissingInvalidAndSessionCredentialsAreRejectedWithBearerChallenges()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var token = (await McpTestHarness.CreateToken(browser, household)).GetProperty("token").GetString()!;

        using var anonymous = harness.Agent(null);
        using var invalid = harness.Agent("fd_mcp_not-a-real-token");
        using var tampered = harness.Agent(token[..^1] + (token[^1] == 'A' ? 'B' : 'A'));
        foreach (var client in new[] { anonymous, invalid, tampered, browser })
        {
            using var response = await harness.Post(client, "tools/list");
            Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
            Assert.Equal("Bearer", Assert.Single(response.Headers.WwwAuthenticate).Scheme);
        }

        using var basic = harness.Anonymous();
        basic.DefaultRequestHeaders.Authorization = new("Basic", token);
        Assert.Equal(HttpStatusCode.Unauthorized, (await harness.Post(basic, "tools/list")).StatusCode);
        using var empty = harness.Anonymous();
        empty.DefaultRequestHeaders.TryAddWithoutValidation("Authorization", "Bearer ");
        Assert.Equal(HttpStatusCode.Unauthorized, (await harness.Post(empty, "tools/list")).StatusCode);
    }

    [Fact]
    public async Task RevokedTokensAndRemovedMembersLoseAccessImmediately()
    {
        await using var harness = await McpTestHarness.Create();
        using var alice = await harness.Browser("alice");
        using var bob = await harness.Browser("bob");
        var household = await McpTestHarness.CreateHousehold(alice, "Home");
        await McpTestHarness.Join(alice, bob, household, "bob@gmail.com");
        var aliceToken = await McpTestHarness.CreateToken(alice, household);
        using var aliceAgent = harness.Agent(aliceToken.GetProperty("token").GetString());
        using var bobAgent = await harness.Agent(bob, household);

        Assert.Null(await harness.Scalar<DateTime?>("SELECT last_used_at FROM mcp_api_tokens WHERE id = @id",
            ("id", aliceToken.GetProperty("id").GetGuid())));
        harness.Clock.Now = McpTestHarness.Start.AddHours(1);
        await harness.Call(aliceAgent, "list_inventory");
        await harness.Call(bobAgent, "list_shopping_items");
        var listed = Assert.Single((await alice.GetFromJsonAsync<JsonElement>(McpTestHarness.Tokens(household))).EnumerateArray());
        Assert.Equal(McpTestHarness.Start.AddHours(1), listed.GetProperty("lastUsedAt").GetDateTimeOffset());

        using var revoked = await alice.DeleteAsync($"{McpTestHarness.Tokens(household)}/{aliceToken.GetProperty("id").GetGuid()}");
        Assert.Equal(HttpStatusCode.NoContent, revoked.StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await harness.Post(aliceAgent, "tools/list")).StatusCode);

        using var removed = await alice.DeleteAsync($"/api/households/{household}/members/{await McpTestHarness.UserId(bob)}");
        Assert.Equal(HttpStatusCode.NoContent, removed.StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await harness.Post(bobAgent, "tools/list")).StatusCode);
    }

    [Fact]
    public async Task AgentsAddListAndUpdateInventoryThroughTheSharedRules()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var agent = await harness.Agent(browser, household);

        var milk = await harness.Call(agent, "add_inventory_item", new { name = "  鮮奶 ", expiresAt = "2026-12-24", category = "dairy" });
        Assert.Equal("鮮奶", milk.GetProperty("name").GetString());
        Assert.Equal(1, milk.GetProperty("quantity").GetDouble());
        Assert.Equal("份", milk.GetProperty("unit").GetString());
        Assert.Equal("fridge", milk.GetProperty("location").GetString());
        Assert.Equal("active", milk.GetProperty("status").GetString());
        Assert.Equal(McpTestHarness.Start, milk.GetProperty("createdAt").GetDateTimeOffset());
        Assert.Equal(1, milk.GetProperty("version").GetInt64());
        var dumplings = await harness.Call(agent, "add_inventory_item", new
        {
            name = "Pork Dumplings", quantity = 20, unit = "顆", storageLocation = "freezer", category = "protein",
        });
        Assert.False(dumplings.TryGetProperty("expiresAt", out _));
        await harness.Call(agent, "add_inventory_item", new { name = "Rice", storageLocation = "pantry", category = "staple" });

        var rest = await browser.GetFromJsonAsync<JsonElement>($"/api/households/{household}/inventory");
        Assert.Equal(3, rest.GetArrayLength());

        Assert.Equal(3, (await harness.Call(agent, "list_inventory")).GetProperty("count").GetInt32());
        Assert.Equal(["Pork Dumplings"], Names(await harness.Call(agent, "list_inventory", new { storageLocation = "freezer" })));
        Assert.Equal(["鮮奶"], Names(await harness.Call(agent, "list_inventory", new { category = "DAIRY" })));
        Assert.Equal(["Pork Dumplings"], Names(await harness.Call(agent, "list_inventory", new { query = "dumpling" })));
        Assert.Empty(Names(await harness.Call(agent, "list_inventory", new { storageLocation = "freezer", query = "rice" })));
        Assert.Contains("storageLocation", await harness.Fail(agent, "list_inventory", new { storageLocation = "garage" }));

        var id = dumplings.GetProperty("id").GetString();
        var updated = await harness.Call(agent, "update_inventory_item", new
        {
            id, version = 1, quantity = 12.5, storageLocation = "fridge", expiresAt = "2026-12-22",
        });
        Assert.Equal("Pork Dumplings", updated.GetProperty("name").GetString());
        Assert.Equal(12.5, updated.GetProperty("quantity").GetDouble());
        Assert.Equal("fridge", updated.GetProperty("location").GetString());
        Assert.Equal("顆", updated.GetProperty("unit").GetString());
        Assert.Equal("2026-12-22", updated.GetProperty("expiresAt").GetString());
        Assert.Equal(2, updated.GetProperty("version").GetInt64());
        var renamed = await harness.Call(agent, "update_inventory_item", new
        {
            id, version = 2, name = "Dumplings", unit = "盒", category = "other", expiresAt = "",
        });
        Assert.Equal("Dumplings", renamed.GetProperty("name").GetString());
        Assert.Equal(JsonValueKind.Null, renamed.GetProperty("expiresAt").ValueKind);
        Assert.Equal("盒", renamed.GetProperty("unit").GetString());

        Assert.Contains("版本衝突", await harness.Fail(agent, "update_inventory_item", new { id, version = 2, name = "Stale" }));
        Assert.Contains("找不到", await harness.Fail(agent, "update_inventory_item", new { id = "missing", version = 1, name = "x" }));
        Assert.Contains("version", await harness.Fail(agent, "update_inventory_item", new { id, version = 0, name = "x" }));
        Assert.Contains("quantity", await harness.Fail(agent, "update_inventory_item", new { id, version = 3, quantity = -1 }));
        Assert.Contains("expiresAt", await harness.Fail(agent, "update_inventory_item", new { id, version = 3, expiresAt = "12/25" }));
        Assert.Contains("name", await harness.Fail(agent, "update_inventory_item", new { id, version = 3, name = " " }));
        Assert.Equal(3, (await harness.Call(agent, "list_inventory", new { query = "Dumplings" })).GetProperty("items")[0]
            .GetProperty("version").GetInt64());
    }

    [Fact]
    public async Task AddingInventoryRejectsInvalidArgumentsWithClearToolErrors()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var agent = await harness.Agent(browser, household);

        Assert.Contains("name", await harness.Fail(agent, "add_inventory_item", new { name = "  " }));
        Assert.Contains("name", await harness.Fail(agent, "add_inventory_item", new { name = (string?)null }));
        Assert.Contains("name", await harness.Fail(agent, "add_shopping_item", new { name = (string?)null }));
        Assert.Contains("name", await harness.Fail(agent, "add_inventory_item", new { name = new string('n', 101) }));
        Assert.Contains("quantity", await harness.Fail(agent, "add_inventory_item", new { name = "Milk", quantity = 0 }));
        Assert.Contains("location", await harness.Fail(agent, "add_inventory_item", new { name = "Milk", storageLocation = "garage" }));
        Assert.Contains("expiresAt", await harness.Fail(agent, "add_inventory_item", new { name = "Milk", expiresAt = "2027-02-30" }));
        Assert.Contains("無法儲存", await harness.Fail(agent, "add_inventory_item", new { name = "Milk\u0000" }));
        Assert.Contains("id", await harness.Fail(agent, "update_inventory_item", new { id = " ", version = 1, name = "x" }));
        Assert.Contains("id", await harness.Fail(agent, "consume_inventory_item", new { id = "\u0000" }));
        Assert.Contains("id", await harness.Fail(agent, "toggle_shopping_item", new { id = "" }));

        Assert.Empty((await browser.GetFromJsonAsync<JsonElement>($"/api/households/{household}/inventory")).EnumerateArray());
    }

    [Fact]
    public async Task ConsumingInventoryReducesQuantityOrMarksTheItemUsedUnderVersionChecks()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var agent = await harness.Agent(browser, household);
        var eggs = (await harness.Call(agent, "add_inventory_item", new { name = "Eggs", quantity = 10, unit = "顆" })).GetProperty("id").GetString();
        var milk = (await harness.Call(agent, "add_inventory_item", new { name = "Milk", quantity = 2 })).GetProperty("id").GetString();

        var fewer = await harness.Call(agent, "consume_inventory_item", new { id = eggs, quantity = 3.5 });
        Assert.Equal(6.5, fewer.GetProperty("quantity").GetDouble());
        Assert.Equal("active", fewer.GetProperty("status").GetString());
        Assert.Equal(2, fewer.GetProperty("version").GetInt64());
        Assert.Contains("版本衝突", await harness.Fail(agent, "consume_inventory_item", new { id = eggs, quantity = 1, expectedVersion = 1 }));
        Assert.Contains("quantity", await harness.Fail(agent, "consume_inventory_item", new { id = eggs, quantity = 0 }));
        var finished = await harness.Call(agent, "consume_inventory_item", new { id = eggs, quantity = 7, expectedVersion = 2 });
        Assert.Equal("consumed", finished.GetProperty("status").GetString());
        Assert.Equal(6.5, finished.GetProperty("quantity").GetDouble());
        Assert.Contains("已用完", await harness.Fail(agent, "consume_inventory_item", new { id = eggs }));

        var used = await harness.Call(agent, "consume_inventory_item", new { id = milk });
        Assert.Equal("consumed", used.GetProperty("status").GetString());
        Assert.Equal(2, used.GetProperty("quantity").GetDouble());
        Assert.Contains("找不到", await harness.Fail(agent, "consume_inventory_item", new { id = "missing" }));

        Assert.Empty(Names(await harness.Call(agent, "list_inventory")));
        Assert.Equal(["Eggs", "Milk"], Names(await harness.Call(agent, "list_inventory", new { includeConsumed = true })).Order());

        using var legacy = await browser.PostAsJsonAsync($"/api/households/{household}/inventory", new { name = "Butter" });
        var butter = (await legacy.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString();
        Assert.Equal("consumed", (await harness.Call(agent, "consume_inventory_item", new { id = butter, quantity = 1 }))
            .GetProperty("status").GetString());
    }

    [Fact]
    public async Task AgentWritesKeepItemsSmallEnoughForTheAppToSaveBack()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var agent = await harness.Agent(browser, household);
        var inventory = $"/api/households/{household}/inventory";
        var oversized = new string('u', InventoryRules.MaxAgentItemBytes);

        Assert.Contains("太大", await harness.Fail(agent, "add_inventory_item", new { name = "Rice", unit = oversized }));
        Assert.Contains("太大", await harness.Fail(agent, "add_inventory_item", new { name = "Rice", category = oversized }));
        Assert.Empty((await browser.GetFromJsonAsync<JsonElement>(inventory)).EnumerateArray());

        // The largest item an agent may store still fits the app's full-item save, even after a longer name.
        var large = await harness.Call(agent, "add_inventory_item", new
        {
            name = "Rice", unit = new string('u', InventoryRules.MaxAgentItemBytes - 1_000),
        });
        var id = large.GetProperty("id").GetString()!;
        var stored = (await browser.GetFromJsonAsync<JsonElement>(inventory))[0];
        var edited = JsonNode.Parse(stored.GetRawText())!;
        edited["name"] = new string('飯', 100);
        edited["expiresAt"] = null;
        using var saved = await browser.PutAsync($"{inventory}/item?id={id}",
            new StringContent(edited.ToJsonString(new JsonSerializerOptions { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping }),
                Encoding.UTF8, "application/json"));
        Assert.Equal(HttpStatusCode.OK, saved.StatusCode);

        Assert.Contains("太大", await harness.Fail(agent, "update_inventory_item", new { id, version = 2, category = new string('c', 5_000) }));
        Assert.Contains("太大", await harness.Fail(agent, "update_inventory_item", new { id, version = 2, unit = oversized }));
        var unchanged = (await browser.GetFromJsonAsync<JsonElement>(inventory))[0];
        Assert.Equal(2, unchanged.GetProperty("version").GetInt64());
        Assert.Equal("other", unchanged.GetProperty("category").GetString());
        var shrunk = await harness.Call(agent, "update_inventory_item", new { id, version = 2, unit = "包" });
        Assert.Equal("包", shrunk.GetProperty("unit").GetString());

        // An item the app saved right at its own limit cannot be grown further by an agent.
        using var full = await browser.PostAsJsonAsync(inventory, new { name = "Beans", quantity = 2, unit = oversized });
        Assert.Equal(HttpStatusCode.Created, full.StatusCode);
        var beans = (await full.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString();
        Assert.Contains("太大", await harness.Fail(agent, "consume_inventory_item", new { id = beans, quantity = 1 }));
        Assert.Equal(1L, await harness.Scalar<long>("SELECT version FROM inventory_items WHERE id = @id", ("id", beans!)));
    }

    [Fact]
    public async Task TheMcpEndpointCapsRequestBodiesGenerouslyAboveTheItemLimit()
    {
        await using var harness = await McpTestHarness.Create();
        var endpoints = harness.Factory.Services.GetRequiredService<EndpointDataSource>().Endpoints
            .OfType<RouteEndpoint>().Where(endpoint => endpoint.RoutePattern.RawText?.Trim('/') == "mcp").ToList();

        Assert.NotEmpty(endpoints);
        foreach (var endpoint in endpoints)
        {
            var limit = endpoint.Metadata.GetMetadata<IRequestSizeLimitMetadata>()?.MaxRequestBodySize;
            Assert.NotNull(limit);
            // Clients that escape every non-ASCII character need about twice the stored size, plus the JSON-RPC envelope.
            Assert.InRange(limit.Value, 2L * InventoryRules.MaxAgentItemBytes + 64 * 1024, 30_000_000L);
        }
    }

    [Fact]
    public async Task ListingAppliesTheAppDefaultsToLegacyItemsWithoutLocationOrCategory()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var agent = await harness.Agent(browser, household);
        var inventory = $"/api/households/{household}/inventory";
        (await browser.PostAsJsonAsync(inventory, new { name = "Butter" })).EnsureSuccessStatusCode();
        (await browser.PostAsJsonAsync(inventory, new { name = "Fish", location = "freezer", category = "Seafood" })).EnsureSuccessStatusCode();
        using var odd = await browser.PostAsJsonAsync(inventory, new { name = "Odd" });
        var oddId = (await odd.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        await harness.Scalar<object>("""
            UPDATE inventory_items SET extra = extra || '{"location": "garage", "category": 5}'::jsonb WHERE id = @id
            """, ("id", oddId));

        Assert.Equal(["Butter", "Odd"], Names(await harness.Call(agent, "list_inventory", new { storageLocation = "fridge" })).Order());
        Assert.Equal(["Fish"], Names(await harness.Call(agent, "list_inventory", new { storageLocation = "freezer" })));
        Assert.Equal(["Butter", "Odd"], Names(await harness.Call(agent, "list_inventory", new { category = "OTHER" })).Order());
        Assert.Equal(["Fish"], Names(await harness.Call(agent, "list_inventory", new { category = "seafood" })));
    }

    [Theory]
    [InlineData("true")]
    [InlineData("false")]
    [InlineData("0")]
    [InlineData("1.5")]
    [InlineData("null")]
    [InlineData("""{"state": "consumed"}""")]
    [InlineData("""["consumed"]""")]
    [InlineData("\"Consumed\"")]
    public async Task ConsumingTreatsLegacyNonConsumedStatusesAsActive(string status)
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var agent = await harness.Agent(browser, household);
        var id = (await harness.Call(agent, "add_inventory_item", new { name = "Jam", quantity = 3, expiresAt = "2026-12-22" }))
            .GetProperty("id").GetString()!;
        // Phase one stored any JSON value for status; the household app shows anything but "consumed" as active.
        await harness.Scalar<object>("UPDATE inventory_items SET extra = jsonb_set(extra, '{status}', @status::jsonb) WHERE id = @id",
            ("status", status), ("id", id));

        Assert.Equal(["Jam"], Names(await harness.Call(agent, "list_inventory")));
        Assert.Equal(["Jam"], Names(await harness.Call(agent, "list_expiring_items")));
        var fewer = await harness.Call(agent, "consume_inventory_item", new { id, quantity = 1 });
        Assert.Equal(2, fewer.GetProperty("quantity").GetDouble());
        var finished = await harness.Call(agent, "consume_inventory_item", new { id });
        Assert.Equal("consumed", finished.GetProperty("status").GetString());
        Assert.Contains("已用完", await harness.Fail(agent, "consume_inventory_item", new { id }));
    }

    [Fact]
    public async Task WritesKeepWorkingOnLegacyItemsWithOddlyTypedFields()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var agent = await harness.Agent(browser, household);
        var id = (await harness.Call(agent, "add_inventory_item", new { name = "Tofu" })).GetProperty("id").GetString()!;
        await harness.Scalar<object>("""
            UPDATE inventory_items SET extra = extra ||
                '{"quantity": "2", "unit": 7, "location": false, "category": [1], "createdAt": {}}'::jsonb
            WHERE id = @id
            """, ("id", id));
        var shopping = (await harness.Call(agent, "add_shopping_item", new { name = "Rice" })).GetProperty("id").GetString()!;
        await harness.Scalar<object>("UPDATE shopping_items SET completed = '\"yes\"'::jsonb WHERE id = @id", ("id", shopping));

        var version = (await harness.Call(agent, "list_inventory")).GetProperty("items")[0].GetProperty("version").GetInt64();
        var renamed = await harness.Call(agent, "update_inventory_item", new { id, version, name = "Silken tofu" });
        Assert.Equal("Silken tofu", renamed.GetProperty("name").GetString());
        Assert.Equal(7, renamed.GetProperty("unit").GetInt32());
        var used = await harness.Call(agent, "consume_inventory_item", new { id, quantity = 0.5 });
        Assert.Equal(0.5, used.GetProperty("quantity").GetDouble());

        Assert.True((await harness.Call(agent, "list_shopping_items")).GetProperty("items")[0].GetProperty("completed").GetBoolean());
        Assert.False((await harness.Call(agent, "toggle_shopping_item", new { id = shopping })).GetProperty("completed").GetBoolean());
    }

    [Theory]
    [InlineData(0.0000005, 0.0000001, 0.0000004)]
    [InlineData(0.3, 0.1, 0.2)]
    [InlineData(1e-300, 5e-301, 5e-301)]
    [InlineData(1e300, 1e-300, 1e300)]
    public async Task ConsumingKeepsTheExactRemainingQuantity(double have, double used, double left)
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var agent = await harness.Agent(browser, household);
        var id = (await harness.Call(agent, "add_inventory_item", new { name = "Salt", quantity = have })).GetProperty("id").GetString();

        var rest = await harness.Call(agent, "consume_inventory_item", new { id, quantity = used });
        Assert.Equal("active", rest.GetProperty("status").GetString());
        Assert.Equal(left, rest.GetProperty("quantity").GetDouble());

        var done = await harness.Call(agent, "consume_inventory_item", new { id, quantity = left });
        Assert.Equal("consumed", done.GetProperty("status").GetString());
        Assert.Equal(left, done.GetProperty("quantity").GetDouble());
    }

    [Fact]
    public async Task ExpiringItemsUseTaipeiDatesAndAConfigurableWindow()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var agent = await harness.Agent(browser, household);
        foreach (var (name, date) in new[] { ("Old", "2026-12-20"), ("Today", "2026-12-21"), ("Soon", "2026-12-24"), ("Later", "2026-12-25") })
            await harness.Call(agent, "add_inventory_item", new { name, expiresAt = date });
        await harness.Call(agent, "add_inventory_item", new { name = "Undated" });
        var used = (await harness.Call(agent, "add_inventory_item", new { name = "Used", expiresAt = "2026-12-20" })).GetProperty("id").GetString();
        await harness.Call(agent, "consume_inventory_item", new { id = used });

        var due = await harness.Call(agent, "list_expiring_items");
        Assert.Equal("2026-12-21", due.GetProperty("today").GetString());
        Assert.Equal(3, due.GetProperty("days").GetInt32());
        var items = due.GetProperty("items").EnumerateArray().ToArray();
        Assert.Equal(["Old", "Today", "Soon"], items.Select(item => item.GetProperty("name").GetString()));
        Assert.Equal(["expired", "today", "upcoming"], items.Select(item => item.GetProperty("expiryStatus").GetString()));
        Assert.Equal([-1, 0, 3], items.Select(item => item.GetProperty("daysUntilExpiry").GetInt32()));
        Assert.Equal(3, due.GetProperty("count").GetInt32());

        Assert.Equal(["Old", "Today"], Names(await harness.Call(agent, "list_expiring_items", new { days = 0 })));
        Assert.Equal(4, (await harness.Call(agent, "list_expiring_items", new { days = 30 })).GetProperty("count").GetInt32());
        Assert.Contains("days", await harness.Fail(agent, "list_expiring_items", new { days = -1 }));
        Assert.Contains("days", await harness.Fail(agent, "list_expiring_items", new { days = 366 }));

        harness.Clock.Now = new DateTimeOffset(2026, 12, 21, 16, 0, 0, TimeSpan.Zero); // 2026-12-22 00:00 Taipei
        Assert.Equal("2026-12-22", (await harness.Call(agent, "list_expiring_items")).GetProperty("today").GetString());
    }

    [Fact]
    public async Task AgentsAddListAndToggleShoppingItems()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var agent = await harness.Agent(browser, household);

        var rice = await harness.Call(agent, "add_shopping_item", new { name = " 白米 " });
        Assert.Equal("白米", rice.GetProperty("name").GetString());
        Assert.False(rice.GetProperty("completed").GetBoolean());
        await harness.Call(agent, "add_shopping_item", new { name = "Salt" });
        Assert.Contains("name", await harness.Fail(agent, "add_shopping_item", new { name = "" }));
        Assert.Contains("name", await harness.Fail(agent, "add_shopping_item", new { name = new string('n', 101) }));

        var listed = await harness.Call(agent, "list_shopping_items");
        Assert.Equal(["白米", "Salt"], Names(listed));
        Assert.Equal(2, listed.GetProperty("count").GetInt32());

        var id = rice.GetProperty("id").GetString();
        var bought = await harness.Call(agent, "toggle_shopping_item", new { id });
        Assert.True(bought.GetProperty("completed").GetBoolean());
        Assert.Equal(2, bought.GetProperty("version").GetInt64());
        var stillBought = await harness.Call(agent, "toggle_shopping_item", new { id, completed = true, expectedVersion = 2 });
        Assert.True(stillBought.GetProperty("completed").GetBoolean());
        Assert.Contains("版本衝突", await harness.Fail(agent, "toggle_shopping_item", new { id, expectedVersion = 1 }));
        Assert.False((await harness.Call(agent, "toggle_shopping_item", new { id })).GetProperty("completed").GetBoolean());
        Assert.Contains("找不到", await harness.Fail(agent, "toggle_shopping_item", new { id = "missing" }));

        var rest = await browser.GetFromJsonAsync<JsonElement>($"/api/households/{household}/shopping");
        Assert.Equal(4, rest.EnumerateArray().First(item => item.GetProperty("id").GetString() == id).GetProperty("version").GetInt64());
    }

    [Fact]
    public async Task TokensOnlyReachTheirBoundHousehold()
    {
        await using var harness = await McpTestHarness.Create();
        using var alice = await harness.Browser("alice");
        var home = await McpTestHarness.CreateHousehold(alice, "Home");
        var office = await McpTestHarness.CreateHousehold(alice, "Office");
        using var homeAgent = await harness.Agent(alice, home);
        using var officeAgent = await harness.Agent(alice, office);

        var homeMilk = (await harness.Call(homeAgent, "add_inventory_item", new { name = "Home milk", expiresAt = "2026-12-21" })).GetProperty("id").GetString();
        var homeList = (await harness.Call(homeAgent, "add_shopping_item", new { name = "Home rice" })).GetProperty("id").GetString();
        await harness.Call(officeAgent, "add_inventory_item", new { name = "Office coffee" });

        Assert.Equal(["Office coffee"], Names(await harness.Call(officeAgent, "list_inventory")));
        Assert.Empty(Names(await harness.Call(officeAgent, "list_expiring_items")));
        Assert.Empty(Names(await harness.Call(officeAgent, "list_shopping_items")));
        Assert.Contains("找不到", await harness.Fail(officeAgent, "update_inventory_item", new { id = homeMilk, version = 1, name = "Stolen" }));
        Assert.Contains("找不到", await harness.Fail(officeAgent, "consume_inventory_item", new { id = homeMilk }));
        Assert.Contains("找不到", await harness.Fail(officeAgent, "toggle_shopping_item", new { id = homeList }));

        var home_ = await alice.GetFromJsonAsync<JsonElement>($"/api/households/{home}/inventory");
        var milk = Assert.Single(home_.EnumerateArray());
        Assert.Equal("Home milk", milk.GetProperty("name").GetString());
        Assert.Equal(1, milk.GetProperty("version").GetInt64());
        Assert.Equal(["Home milk"], Names(await harness.Call(homeAgent, "list_expiring_items")));
    }

    [Fact]
    public async Task ToolsRecheckMembershipInsideTheirTransaction()
    {
        await using var harness = await McpTestHarness.Create();
        using var alice = await harness.Browser("alice");
        using var bob = await harness.Browser("bob");
        var household = await McpTestHarness.CreateHousehold(alice, "Home");
        await McpTestHarness.Join(alice, bob, household, "bob@gmail.com");
        var bobId = await McpTestHarness.UserId(bob);
        using var removed = await alice.DeleteAsync($"/api/households/{household}/members/{bobId}");
        Assert.Equal(HttpStatusCode.NoContent, removed.StatusCode);

        // Simulates a membership removal that commits after the Bearer token was verified for this request.
        var context = new McpExecutionContext(bobId, household, new HashSet<string> { McpExecutionContext.HouseholdScope });
        var http = new HttpContextAccessor { HttpContext = new DefaultHttpContext { User = context.ToPrincipal("test") } };
        await using var source = NpgsqlDataSource.Create(harness.ConnectionString);
        var tools = new FreshDaysMcpTools(http, source, harness.Clock);

        var error = await Assert.ThrowsAsync<McpException>(() => tools.AddShoppingItem("Snacks"));
        Assert.Contains("不是此家庭的成員", error.Message);
        Assert.Empty((await alice.GetFromJsonAsync<JsonElement>($"/api/households/{household}/shopping")).EnumerateArray());
    }

    [Fact]
    public async Task AlternativeCredentialResolversShareTheContextAndNeedTheHouseholdScope()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var user = await McpTestHarness.UserId(browser);
        var resolver = new FixedResolver(new McpExecutionContext(user, household, new HashSet<string> { McpExecutionContext.HouseholdScope }));
        await using var factory = harness.Factory.WithWebHostBuilder(builder =>
            builder.ConfigureTestServices(services => services.AddSingleton<IMcpAccessTokenResolver>(resolver)));
        using var agent = factory.CreateClient(new() { BaseAddress = new("https://localhost") });
        agent.DefaultRequestHeaders.Authorization = new("Bearer", "oauth-access-token");

        await harness.Call(agent, "add_shopping_item", new { name = "Milk" });
        Assert.Single((await browser.GetFromJsonAsync<JsonElement>($"/api/households/{household}/shopping")).EnumerateArray());

        resolver.Context = resolver.Context with { Scopes = new HashSet<string> { "household:read" } };
        Assert.Equal(HttpStatusCode.Forbidden, (await harness.Post(agent, "tools/list")).StatusCode);
    }

    private sealed class FixedResolver(McpExecutionContext context) : IMcpAccessTokenResolver
    {
        public McpExecutionContext Context { get; set; } = context;

        public Task<McpExecutionContext?> Resolve(string token, string resource, CancellationToken cancellationToken) =>
            Task.FromResult<McpExecutionContext?>(token == "oauth-access-token" ? Context : null);
    }

    private static string[] Names(JsonElement payload) =>
        payload.GetProperty("items").EnumerateArray().Select(item => item.GetProperty("name").GetString()!).ToArray();
}
