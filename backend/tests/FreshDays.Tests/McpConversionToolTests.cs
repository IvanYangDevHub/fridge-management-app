using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using ModelContextProtocol;
using Npgsql;
using Xunit;
using static FreshDays.Tests.InventorySuggestionApiTests;
using static FreshDays.Tests.ShoppingConversionApiTests;

namespace FreshDays.Tests;

public class McpConversionToolTests
{
    [Fact]
    public async Task BothToolsAreListedWithDescriptionsAndAnItemSchema()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var agent = await harness.Agent(browser, household);

        var tools = (await harness.Rpc(agent, "tools/list")).GetProperty("tools").EnumerateArray()
            .ToDictionary(tool => tool.GetProperty("name").GetString()!);
        var suggest = tools["suggest_inventory_defaults"];
        Assert.Contains("history", suggest.GetProperty("description").GetString());
        Assert.True(suggest.GetProperty("annotations").GetProperty("readOnlyHint").GetBoolean());
        Assert.Equal(["names"], suggest.GetProperty("inputSchema").GetProperty("required").EnumerateArray().Select(name => name.GetString()));
        var convert = tools["convert_shopping_to_inventory"];
        Assert.Contains("獨立", convert.GetProperty("description").GetString());
        var item = convert.GetProperty("inputSchema").GetProperty("properties").GetProperty("items").GetProperty("items");
        Assert.Equal(["shoppingItemId"], item.GetProperty("required").EnumerateArray().Select(name => name.GetString()));
        Assert.Equal(["shoppingItemId", "shoppingItemVersion", "name", "location", "category", "expiresAt", "quantity", "unit"],
            item.GetProperty("properties").EnumerateObject().Select(property => property.Name));
        Assert.Contains("null", item.GetProperty("properties").GetProperty("expiresAt").GetProperty("description").GetString());
    }

    [Fact]
    public async Task AgentsWithEitherCredentialGetTheSharedSuggestions()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        await Seed(harness, household, "jam", "自製果醬", """
            {"location": "fridge", "category": "seasoning", "status": "consumed", "createdAt": "2026-11-01T00:00:00.000Z"}
            """, "\"2026-12-01\"");
        using var personal = await harness.Agent(browser, household);
        using var oauth = harness.Agent((await OAuthTestKit.Authorize(harness, browser, household)).AccessToken);

        foreach (var agent in new[] { personal, oauth })
        {
            var result = await harness.Call(agent, "suggest_inventory_defaults", new { names = new[] { "自製果醬", "高麗菜", "電池" } });
            Assert.Equal(3, result.GetProperty("count").GetInt32());
            var suggestions = result.GetProperty("suggestions").EnumerateArray().ToArray();
            AssertSuggestion(suggestions[0], "自製果醬", "fridge", "seasoning", 30, "2027-01-20", "history");
            AssertSuggestion(suggestions[1], "高麗菜", "fridge", "vegetable", 7, "2026-12-28", "preset");
            AssertSuggestion(suggestions[2], "電池", "fridge", "other", null, null, "none");

            var dated = await harness.Call(agent, "suggest_inventory_defaults", new { names = new[] { "高麗菜" }, baseDate = "2027-02-27" });
            Assert.Equal("2027-03-06", dated.GetProperty("suggestions")[0].GetProperty("expiresAt").GetString());
        }

        Assert.Contains("names", await harness.Fail(personal, "suggest_inventory_defaults", new { names = Array.Empty<string>() }));
        Assert.Contains("names", await harness.Fail(personal, "suggest_inventory_defaults", new { names = Enumerable.Repeat("米", 51) }));
        Assert.Contains("names", await harness.Fail(oauth, "suggest_inventory_defaults", new { names = new[] { "米", " " } }));
        Assert.Contains("baseDate", await harness.Fail(oauth, "suggest_inventory_defaults", new { names = new[] { "米" }, baseDate = "12/26" }));

        var last = await harness.Call(personal, "suggest_inventory_defaults", new { names = new[] { "牛奶", "自製果醬" }, baseDate = "9999-12-31" });
        AssertSuggestion(last.GetProperty("suggestions")[0], "牛奶", "fridge", "dairy", 7, null, "preset");
        AssertSuggestion(last.GetProperty("suggestions")[1], "自製果醬", "fridge", "seasoning", 30, null, "history");
    }

    [Fact]
    public async Task ConvertingOnTheLastRepresentableDayStoresNoExpiryInsteadOfFailing()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var agent = await harness.Agent(browser, household);
        var milk = await AddShopping(browser, household, "牛奶");
        var dated = await AddShopping(browser, household, "鮮奶");
        harness.Clock.Now = new DateTimeOffset(9999, 12, 30, 20, 0, 0, TimeSpan.Zero); // 9999-12-31 04:00 Taipei

        var result = await harness.Call(agent, "convert_shopping_to_inventory", new
        {
            items = new object[] { new { shoppingItemId = milk.Id }, new { shoppingItemId = dated.Id, expiresAt = "9999-12-31" } },
        });

        var created = result.GetProperty("createdInventoryItems").EnumerateArray().ToArray();
        AssertItem(created[0], "牛奶", "fridge", "dairy", null, 1, "份");
        AssertItem(created[1], "鮮奶", "fridge", "dairy", "9999-12-31", 1, "份");
        Assert.Equal([milk.Id, dated.Id], result.GetProperty("deletedShoppingItemIds").EnumerateArray().Select(id => id.GetString()));
    }

    [Fact]
    public async Task ConvertingUsesTheChronologicallyLatestHistoryAndSurvivesFarFutureCreationTimes()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        // Textually newer but three hours earlier than the UTC record.
        await Seed(harness, household, "a-taipei", "泡菜", """
            {"location": "pantry", "category": "taipei", "createdAt": "2026-12-02T01:00:00+08:00"}
            """, "\"2026-12-30\"");
        await Seed(harness, household, "b-utc", "泡菜", """
            {"location": "freezer", "category": "utc", "createdAt": "2026-12-01T20:00:00Z"}
            """, "\"2026-12-05\"");
        await Seed(harness, household, "c-soon", "泡菜", """{"location": "fridge", "category": "soon", "createdAt": "soon"}""", null);
        await Seed(harness, household, "far", "蜂蜜", """
            {"location": "pantry", "category": "far", "createdAt": "9999-12-31T20:00:00Z"}
            """, "\"9999-12-31\"");
        using var agent = await harness.Agent(browser, household);
        var kimchi = await AddShopping(browser, household, "泡菜");
        var honey = await AddShopping(browser, household, "蜂蜜");

        var result = await harness.Call(agent, "convert_shopping_to_inventory", new
        {
            items = new object[] { new { shoppingItemId = kimchi.Id }, new { shoppingItemId = honey.Id } },
        });

        var created = result.GetProperty("createdInventoryItems").EnumerateArray().ToArray();
        AssertItem(created[0], "泡菜", "freezer", "utc", "2026-12-24", 1, "份");
        AssertItem(created[1], "蜂蜜", "pantry", "far", null, 1, "份");
    }

    [Fact]
    public async Task ConvertingFillsOmittedFieldsFromSuggestionsAndKeepsExplicitValues()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        await Seed(harness, household, "old-jam", "自製果醬", """
            {"location": "pantry", "category": "seasoning", "status": "consumed", "createdAt": "2026-11-01T00:00:00.000Z"}
            """, "\"2026-12-01\"");
        using var agent = await harness.Agent(browser, household);
        var jam = await AddShopping(browser, household, "自製果醬");
        var cabbage = await AddShopping(browser, household, "高麗菜");
        var milk = await AddShopping(browser, household, "鮮奶");
        var tofu = await AddShopping(browser, household, "豆腐");
        var unknown = await AddShopping(browser, household, "電池");
        var kept = await AddShopping(browser, household, "鹽");
        cabbage = await Toggle(browser, household, cabbage, "高麗菜");

        var result = await harness.Call(agent, "convert_shopping_to_inventory", new
        {
            items = new object[]
            {
                new { shoppingItemId = jam.Id },
                new { shoppingItemId = cabbage.Id, shoppingItemVersion = cabbage.Version, quantity = 2, unit = "顆" },
                new { shoppingItemId = milk.Id, name = "小農鮮奶", location = "pantry", category = "drink", expiresAt = "2027-01-01" },
                new { shoppingItemId = tofu.Id, expiresAt = (string?)null },
                new { shoppingItemId = unknown.Id },
            },
        });

        Assert.Equal([jam.Id, cabbage.Id, milk.Id, tofu.Id, unknown.Id],
            result.GetProperty("deletedShoppingItemIds").EnumerateArray().Select(id => id.GetString()));
        var created = result.GetProperty("createdInventoryItems").EnumerateArray().ToArray();
        AssertItem(created[0], "自製果醬", "pantry", "seasoning", "2027-01-20", 1, "份");
        AssertItem(created[1], "高麗菜", "fridge", "vegetable", "2026-12-28", 2, "顆");
        AssertItem(created[2], "小農鮮奶", "pantry", "drink", "2027-01-01", 1, "份");
        AssertItem(created[3], "豆腐", "fridge", "protein", null, 1, "份");
        AssertItem(created[4], "電池", "fridge", "other", null, 1, "份");
        Assert.All(created, item => Assert.Equal(McpTestHarness.Start, item.GetProperty("createdAt").GetDateTimeOffset()));

        var inventory = await browser.GetFromJsonAsync<JsonElement>(Inventory(household));
        Assert.Equal(6, inventory.GetArrayLength());
        Assert.Equal(2, inventory.EnumerateArray().Count(item => item.GetProperty("name").GetString() == "自製果醬"));
        var shopping = Assert.Single((await browser.GetFromJsonAsync<JsonElement>(Shopping(household))).EnumerateArray());
        Assert.Equal(kept.Id, shopping.GetProperty("id").GetString());
    }

    [Fact]
    public async Task ConvertingLabelledGroceriesStoresTheFoodsDefaultsNotTheLabels()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var agent = await harness.Agent(browser, household);
        var milk = await AddShopping(browser, household, "牛奶（無糖）");
        var soy = await AddShopping(browser, household, "豆漿無糖");
        var yogurt = await AddShopping(browser, household, "優格(低糖)");
        var sugar = await AddShopping(browser, household, "冰糖");

        var result = await harness.Call(agent, "convert_shopping_to_inventory", new
        {
            items = new object[]
            {
                new { shoppingItemId = milk.Id },
                new { shoppingItemId = soy.Id },
                new { shoppingItemId = yogurt.Id },
                new { shoppingItemId = sugar.Id },
            },
        });

        var created = result.GetProperty("createdInventoryItems").EnumerateArray().ToArray();
        AssertItem(created[0], "牛奶（無糖）", "fridge", "dairy", "2026-12-28", 1, "份");
        AssertItem(created[1], "豆漿無糖", "fridge", "protein", "2026-12-26", 1, "份");
        AssertItem(created[2], "優格(低糖)", "fridge", "dairy", "2027-01-04", 1, "份");
        AssertItem(created[3], "冰糖", "pantry", "seasoning", "2028-12-20", 1, "份");
    }

    [Fact]
    public async Task ConvertingIntoAnotherLocationThanSuggestedGuessesNoExpiry()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        // The household froze chicken for 90 days; a chilled batch must not inherit that.
        await Seed(harness, household, "frozen-chicken", "雞肉", """
            {"location": "freezer", "category": "protein", "status": "consumed", "createdAt": "2026-09-01T00:00:00Z"}
            """, "\"2026-11-30\"");
        using var agent = await harness.Agent(browser, household);
        var chilled = await AddShopping(browser, household, "雞肉");
        var frozen = await AddShopping(browser, household, "雞肉");
        var dumplings = await AddShopping(browser, household, "冷凍水餃");
        var pantryDumplings = await AddShopping(browser, household, "冷凍水餃");
        var dated = await AddShopping(browser, household, "雞肉");
        var undated = await AddShopping(browser, household, "雞肉");

        var result = await harness.Call(agent, "convert_shopping_to_inventory", new
        {
            items = new object[]
            {
                new { shoppingItemId = chilled.Id, location = "fridge" },
                new { shoppingItemId = frozen.Id, location = "freezer" },
                new { shoppingItemId = dumplings.Id },
                new { shoppingItemId = pantryDumplings.Id, location = "pantry" },
                new { shoppingItemId = dated.Id, location = "fridge", expiresAt = "2026-12-28" },
                new { shoppingItemId = undated.Id, expiresAt = (string?)null },
            },
        });

        var created = result.GetProperty("createdInventoryItems").EnumerateArray().ToArray();
        AssertItem(created[0], "雞肉", "fridge", "protein", null, 1, "份");
        AssertItem(created[1], "雞肉", "freezer", "protein", "2027-03-21", 1, "份");
        AssertItem(created[2], "冷凍水餃", "freezer", "staple", "2027-03-21", 1, "份");
        AssertItem(created[3], "冷凍水餃", "pantry", "staple", null, 1, "份");
        AssertItem(created[4], "雞肉", "fridge", "protein", "2026-12-28", 1, "份");
        AssertItem(created[5], "雞肉", "freezer", "protein", null, 1, "份");
    }

    [Fact]
    public async Task OAuthAgentsConvertAndSeeConflictsWithTheirIds()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        using var outsider = await harness.Browser("outsider");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var other = await McpTestHarness.CreateHousehold(outsider, "Office");
        using var agent = harness.Agent((await OAuthTestKit.Authorize(harness, browser, household)).AccessToken);
        var rice = await AddShopping(browser, household, "米");
        var stale = await AddShopping(browser, household, "雞蛋");
        await Toggle(browser, household, stale, "雞蛋");
        var foreign = await AddShopping(outsider, other, "咖啡");

        var error = await harness.Fail(agent, "convert_shopping_to_inventory", new
        {
            items = new object[]
            {
                new { shoppingItemId = rice.Id },
                new { shoppingItemId = stale.Id, shoppingItemVersion = stale.Version },
                new { shoppingItemId = foreign.Id },
                new { shoppingItemId = "missing" },
            },
        });
        Assert.Contains("衝突", error);
        Assert.Contains($"{stale.Id}、{foreign.Id}、missing", error);
        Assert.DoesNotContain(rice.Id, error);
        Assert.Empty((await browser.GetFromJsonAsync<JsonElement>(Inventory(household))).EnumerateArray());
        Assert.Equal(2, (await browser.GetFromJsonAsync<JsonElement>(Shopping(household))).GetArrayLength());
        Assert.Single((await outsider.GetFromJsonAsync<JsonElement>(Shopping(other))).EnumerateArray());

        var converted = await harness.Call(agent, "convert_shopping_to_inventory", new
        {
            items = new[] { new { shoppingItemId = rice.Id, shoppingItemVersion = rice.Version } },
        });
        AssertItem(converted.GetProperty("createdInventoryItems")[0], "米", "pantry", "staple", "2027-06-19", 1, "份");
        Assert.Single((await browser.GetFromJsonAsync<JsonElement>(Shopping(household))).EnumerateArray());
    }

    [Fact]
    public async Task InvalidConversionArgumentsFailWithClearToolErrors()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var agent = await harness.Agent(browser, household);
        var rice = await AddShopping(browser, household, "米");
        const string tool = "convert_shopping_to_inventory";

        Assert.Contains("items", await harness.Fail(agent, tool, new { items = Array.Empty<object>() }));
        Assert.Contains("items", await harness.Fail(agent, tool, new
        {
            items = Enumerable.Range(0, 51).Select(index => new { shoppingItemId = $"id-{index}" }),
        }));
        Assert.Contains("重複", await harness.Fail(agent, tool, new
        {
            items = new[] { new { shoppingItemId = rice.Id }, new { shoppingItemId = rice.Id } },
        }));
        Assert.Contains("shoppingItemId", await harness.Fail(agent, tool, new { items = new[] { new { shoppingItemId = " " } } }));
        Assert.Contains("shoppingItemVersion", await harness.Fail(agent, tool, new
        {
            items = new[] { new { shoppingItemId = rice.Id, shoppingItemVersion = 0 } },
        }));
        Assert.Contains("location", await harness.Fail(agent, tool, new
        {
            items = new[] { new { shoppingItemId = rice.Id, location = "garage" } },
        }));
        Assert.Contains("quantity", await harness.Fail(agent, tool, new
        {
            items = new[] { new { shoppingItemId = rice.Id, quantity = -1 } },
        }));
        Assert.Contains("name", await harness.Fail(agent, tool, new { items = new[] { new { shoppingItemId = rice.Id, name = " " } } }));
        Assert.Contains("無法儲存", await harness.Fail(agent, tool, new
        {
            items = new[] { new { shoppingItemId = rice.Id, name = "米\u0000" } },
        }));
        foreach (var items in new[] { "[null]", $$"""[{"shoppingItemId": "{{rice.Id}}"}, null]""" })
            Assert.Contains("null", await harness.Fail(agent, tool, new { items = JsonDocument.Parse(items).RootElement }));
        foreach (var expiresAt in new object[] { "2027-02-30", "", 20270101, true })
            Assert.Contains("expiresAt", await harness.Fail(agent, tool, new
            {
                items = new[] { new { shoppingItemId = rice.Id, expiresAt } },
            }));

        Assert.Empty((await browser.GetFromJsonAsync<JsonElement>(Inventory(household))).EnumerateArray());
        Assert.Single((await browser.GetFromJsonAsync<JsonElement>(Shopping(household))).EnumerateArray());
    }

    [Fact]
    public async Task ToolsRejectMissingListsAndRecheckMembership()
    {
        await using var harness = await McpTestHarness.Create();
        using var alice = await harness.Browser("alice");
        using var bob = await harness.Browser("bob");
        var household = await McpTestHarness.CreateHousehold(alice, "Home");
        await McpTestHarness.Join(alice, bob, household, "bob@gmail.com");
        var aliceId = await McpTestHarness.UserId(alice);
        var bobId = await McpTestHarness.UserId(bob);
        var rice = await AddShopping(alice, household, "米");
        await using var source = NpgsqlDataSource.Create(harness.ConnectionString);
        FreshDaysMcpTools Tools(Guid user) => new(new HttpContextAccessor
        {
            HttpContext = new DefaultHttpContext
            {
                User = new McpExecutionContext(user, household, new HashSet<string> { McpExecutionContext.HouseholdScope })
                    .ToPrincipal("test"),
            },
        }, source, harness.Clock);

        Assert.Contains("names", (await Assert.ThrowsAsync<McpException>(() => Tools(aliceId).SuggestInventoryDefaults(null!))).Message);
        Assert.Contains("items", (await Assert.ThrowsAsync<McpException>(() => Tools(aliceId).ConvertShoppingToInventory(null!))).Message);

        using var removed = await alice.DeleteAsync($"/api/households/{household}/members/{bobId}");
        Assert.Equal(System.Net.HttpStatusCode.NoContent, removed.StatusCode);
        Assert.Contains("不是此家庭的成員", (await Assert.ThrowsAsync<McpException>(() =>
            Tools(bobId).ConvertShoppingToInventory([new McpConversionItem { ShoppingItemId = rice.Id }]))).Message);
        Assert.Contains("不是此家庭的成員", (await Assert.ThrowsAsync<McpException>(() =>
            Tools(bobId).SuggestInventoryDefaults(["米"]))).Message);
        Assert.Single((await alice.GetFromJsonAsync<JsonElement>(Shopping(household))).EnumerateArray());
    }

    private static void AssertItem(JsonElement item, string name, string location, string category, string? expiresAt,
        double quantity, string unit)
    {
        Assert.Equal(name, item.GetProperty("name").GetString());
        Assert.Equal(location, item.GetProperty("location").GetString());
        Assert.Equal(category, item.GetProperty("category").GetString());
        Assert.Equal(expiresAt, item.TryGetProperty("expiresAt", out var date) ? date.GetString() : null);
        Assert.Equal(quantity, item.GetProperty("quantity").GetDouble());
        Assert.Equal(unit, item.GetProperty("unit").GetString());
        Assert.Equal(1, item.GetProperty("version").GetInt64());
        Assert.Equal("active", item.GetProperty("status").GetString());
    }
}
