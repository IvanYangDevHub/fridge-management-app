using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Xunit;

namespace FreshDays.Tests;

public class ShoppingConversionApiTests
{
    [Fact]
    public async Task ConvertingCreatesSeparateBatchesAndDeletesOnlyTheConvertedShoppingItems()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        using var existing = await browser.PostAsJsonAsync(Inventory(household), new { name = "全脂鮮奶", quantity = 1, unit = "瓶" });
        existing.EnsureSuccessStatusCode();
        var milk = await AddShopping(browser, household, "鮮奶");
        var cabbage = await AddShopping(browser, household, " 高麗菜 ");
        var salt = await AddShopping(browser, household, "鹽");
        milk = await Toggle(browser, household, milk, "鮮奶");
        harness.Clock.Now = McpTestHarness.Start.AddMinutes(3);

        using var response = await Convert(browser, household, new object[]
        {
            new
            {
                shoppingItemId = milk.Id, shoppingItemVersion = milk.Version, name = " 全脂鮮奶 ", location = "fridge",
                category = "dairy", expiresAt = "2027-01-02", quantity = 2, unit = "瓶",
            },
            new { shoppingItemId = cabbage.Id, shoppingItemVersion = cabbage.Version, expiresAt = (string?)null },
        });

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        var result = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal([milk.Id, cabbage.Id], result.GetProperty("deletedShoppingItemIds").EnumerateArray().Select(id => id.GetString()));
        var created = result.GetProperty("createdInventoryItems").EnumerateArray().ToArray();
        Assert.Equal(2, created.Length);
        Assert.Equal("全脂鮮奶", created[0].GetProperty("name").GetString());
        Assert.Equal(2, created[0].GetProperty("quantity").GetDouble());
        Assert.Equal("瓶", created[0].GetProperty("unit").GetString());
        Assert.Equal("fridge", created[0].GetProperty("location").GetString());
        Assert.Equal("dairy", created[0].GetProperty("category").GetString());
        Assert.Equal("2027-01-02", created[0].GetProperty("expiresAt").GetString());
        // Omitted fields get the same defaults as adding an item; the shopping name is trimmed.
        Assert.Equal("高麗菜", created[1].GetProperty("name").GetString());
        Assert.Equal(1, created[1].GetProperty("quantity").GetDouble());
        Assert.Equal("份", created[1].GetProperty("unit").GetString());
        Assert.Equal("fridge", created[1].GetProperty("location").GetString());
        Assert.Equal("other", created[1].GetProperty("category").GetString());
        Assert.False(created[1].TryGetProperty("expiresAt", out _));
        foreach (var item in created)
        {
            Assert.True(Guid.TryParse(item.GetProperty("id").GetString(), out _));
            Assert.Equal(1, item.GetProperty("version").GetInt64());
            Assert.Equal("active", item.GetProperty("status").GetString());
            Assert.Equal("2026-12-21T02:03:00.000Z", item.GetProperty("createdAt").GetString());
        }

        var inventory = (await browser.GetFromJsonAsync<JsonElement>(Inventory(household))).EnumerateArray().ToArray();
        Assert.Equal(3, inventory.Length);
        Assert.Equal(2, inventory.Count(item => item.GetProperty("name").GetString() == "全脂鮮奶"));
        foreach (var item in created)
            Assert.True(JsonElement.DeepEquals(item, Assert.Single(inventory,
                stored => stored.GetProperty("id").GetString() == item.GetProperty("id").GetString())));
        var shopping = Assert.Single((await browser.GetFromJsonAsync<JsonElement>(Shopping(household))).EnumerateArray());
        Assert.Equal(salt.Id, shopping.GetProperty("id").GetString());
        Assert.Equal(salt.Version, shopping.GetProperty("version").GetInt64());
        Assert.Equal("鹽", shopping.GetProperty("name").GetString());
    }

    [Fact]
    public async Task MissingOrChangedShoppingItemsRollBackTheWholeConversion()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        using var outsider = await harness.Browser("outsider");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var other = await McpTestHarness.CreateHousehold(outsider, "Office");
        var rice = await AddShopping(browser, household, "米");
        var eggs = await AddShopping(browser, household, "雞蛋");
        var stale = eggs;
        eggs = await Toggle(browser, household, eggs, "雞蛋");
        var foreign = await AddShopping(outsider, other, "咖啡");

        await AssertConflict(browser, household, [Item(rice), Item(stale)], stale.Id);
        await AssertConflict(browser, household, [Item(rice), Item(("missing", 1))], "missing");
        await AssertConflict(browser, household, [Item(foreign), Item(rice)], foreign.Id);
        await AssertConflict(browser, household, [Item(("gone", 1)), Item(rice), Item(stale), Item(foreign)],
            "gone", stale.Id, foreign.Id);

        Assert.Empty((await browser.GetFromJsonAsync<JsonElement>(Inventory(household))).EnumerateArray());
        Assert.Equal([rice.Id, eggs.Id], (await browser.GetFromJsonAsync<JsonElement>(Shopping(household))).EnumerateArray()
            .Select(item => item.GetProperty("id").GetString()));
        Assert.Single((await outsider.GetFromJsonAsync<JsonElement>(Shopping(other))).EnumerateArray());

        using var retried = await Convert(browser, household, [Item(rice), Item(eggs)]);
        Assert.Equal(HttpStatusCode.OK, retried.StatusCode);
        await AssertConflict(browser, household, [Item(rice)], rice.Id);
    }

    [Fact]
    public async Task AFailureAfterSomeItemsWereWrittenLeavesNothingBehind()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var rice = await AddShopping(browser, household, "米");
        var beans = await AddShopping(browser, household, "豆子");

        // The second item only fails the stored-size check, after the first one was inserted.
        using var response = await Convert(browser, household, new object[]
        {
            Item(rice),
            new { shoppingItemId = beans.Id, shoppingItemVersion = beans.Version, unit = new string('u', InventoryRules.MaxAgentItemBytes) },
        });

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Empty((await browser.GetFromJsonAsync<JsonElement>(Inventory(household))).EnumerateArray());
        Assert.Equal(2, (await browser.GetFromJsonAsync<JsonElement>(Shopping(household))).GetArrayLength());
    }

    [Fact]
    public async Task ConcurrentConversionsOfTheSameItemConvertItOnce()
    {
        await using var harness = await McpTestHarness.Create();
        using var alice = await harness.Browser("alice");
        using var bob = await harness.Browser("bob");
        var household = await McpTestHarness.CreateHousehold(alice, "Home");
        await McpTestHarness.Join(alice, bob, household, "bob@gmail.com");
        var rice = await AddShopping(alice, household, "米");
        var salt = await AddShopping(alice, household, "鹽");

        var results = await Task.WhenAll(
            Convert(alice, household, [Item(rice), Item(salt)]),
            Convert(bob, household, [Item(salt), Item(rice)]));
        using var winner = Assert.Single(results, response => response.StatusCode == HttpStatusCode.OK);
        using var loser = Assert.Single(results, response => response.StatusCode == HttpStatusCode.Conflict);

        Assert.Equal(2, (await alice.GetFromJsonAsync<JsonElement>(Inventory(household))).GetArrayLength());
        Assert.Empty((await alice.GetFromJsonAsync<JsonElement>(Shopping(household))).EnumerateArray());
    }

    [Fact]
    public async Task InvalidConversionRequestsAreRejectedWithoutChanges()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var rice = await AddShopping(browser, household, "米");
        var valid = $$"""{"shoppingItemId":"{{rice.Id}}","shoppingItemVersion":{{rice.Version}}""";
        string With(string fields) => $$"""{"items":[{{valid}}{{fields}}}]}""";
        var many = JsonSerializer.Serialize(new
        {
            items = Enumerable.Range(0, 51).Select(index => new { shoppingItemId = $"id-{index}", shoppingItemVersion = 1 }),
        });

        foreach (var body in new[]
                 {
                     "[", "[]", "{}", """{"items":null}""", """{"items":{}}""", """{"items":[]}""", many, """{"items":[1]}""",
                     """{"items":[{"shoppingItemVersion":1}]}""", """{"items":[{"shoppingItemId":" ","shoppingItemVersion":1}]}""",
                     """{"items":[{"shoppingItemId":"a\u0000","shoppingItemVersion":1}]}""",
                     """{"items":[{"shoppingItemId":1,"shoppingItemVersion":1}]}""",
                     $$"""{"items":[{"shoppingItemId":"{{rice.Id}}"}]}""",
                     $$"""{"items":[{"shoppingItemId":"{{rice.Id}}","shoppingItemVersion":0}]}""",
                     $$"""{"items":[{"shoppingItemId":"{{rice.Id}}","shoppingItemVersion":-1}]}""",
                     $$"""{"items":[{"shoppingItemId":"{{rice.Id}}","shoppingItemVersion":"1"}]}""",
                     $$"""{"items":[{"shoppingItemId":"{{rice.Id}}","shoppingItemVersion":1.5}]}""",
                     $$"""{"items":[{"shoppingItemId":"{{rice.Id}}","shoppingItemVersion":null}]}""",
                     $$"""{"items":[{{valid}}},{{valid}}}]}""",
                     With(""","name":" " """), With(""","name":null"""), With(""","name":12"""),
                     With($$""","name":"{{new string('米', 101)}}" """), With(""","name":"米\u0000" """),
                     With(""","name":"\uD800" """), With(""","location":"garage" """), With(""","location":null"""),
                     With(""","category":5"""), With(""","category":"a\u0000" """), With(""","unit":[]"""),
                     With(""","unit":"a\u0000" """), With(""","quantity":0"""), With(""","quantity":-1"""),
                     With(""","quantity":"1" """), With(""","quantity":null"""), With(""","quantity":1e400"""),
                     With(""","expiresAt":"2027-02-30" """), With(""","expiresAt":"" """), With(""","expiresAt":20270101"""),
                 })
        {
            using var response = await browser.PostAsync(Path(household), new StringContent(body, Encoding.UTF8, "application/json"));
            Assert.True(HttpStatusCode.BadRequest == response.StatusCode, $"{response.StatusCode}: {body}");
        }

        Assert.Empty((await browser.GetFromJsonAsync<JsonElement>(Inventory(household))).EnumerateArray());
        var remaining = Assert.Single((await browser.GetFromJsonAsync<JsonElement>(Shopping(household))).EnumerateArray());
        Assert.Equal(rice.Version, remaining.GetProperty("version").GetInt64());

        // Fifty items is the limit, not past it; unknown fields are ignored.
        var fifty = new List<object> { new { shoppingItemId = rice.Id, shoppingItemVersion = rice.Version, note = "x" } };
        for (var index = 1; index < 50; index++)
            fifty.Add(Item(await AddShopping(browser, household, $"item {index}")));
        using var converted = await Convert(browser, household, fifty.ToArray());
        Assert.Equal(HttpStatusCode.OK, converted.StatusCode);
        Assert.Equal(50, (await browser.GetFromJsonAsync<JsonElement>(Inventory(household))).GetArrayLength());
        Assert.All((await browser.GetFromJsonAsync<JsonElement>(Inventory(household))).EnumerateArray(),
            item => Assert.False(item.TryGetProperty("note", out _)));
    }

    [Fact]
    public async Task ConvertingRequiresAMemberSessionFromTheSameOrigin()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        using var outsider = await harness.Browser("outsider");
        using var anonymous = harness.Anonymous();
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var rice = await AddShopping(browser, household, "米");
        using var agent = await harness.Agent(browser, household);
        object[] items = [Item(rice)];

        Assert.Equal(HttpStatusCode.Unauthorized, (await Convert(anonymous, household, items)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await Convert(agent, household, items)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await Convert(outsider, household, items)).StatusCode);
        foreach (var site in new[] { "cross-site", "same-site" })
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, Path(household)) { Content = JsonContent.Create(new { items }) };
            request.Headers.Add("Sec-Fetch-Site", site);
            Assert.Equal(HttpStatusCode.Unauthorized, (await browser.SendAsync(request)).StatusCode);
        }
        Assert.Single((await browser.GetFromJsonAsync<JsonElement>(Shopping(household))).EnumerateArray());

        using var sameOrigin = new HttpRequestMessage(HttpMethod.Post, Path(household)) { Content = JsonContent.Create(new { items }) };
        sameOrigin.Headers.Add("Sec-Fetch-Site", "same-origin");
        Assert.Equal(HttpStatusCode.OK, (await browser.SendAsync(sameOrigin)).StatusCode);
    }

    private static async Task AssertConflict(HttpClient browser, Guid household, object[] items, params string[] ids)
    {
        using var response = await Convert(browser, household, items);
        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(ids, body.GetProperty("shoppingItemIds").EnumerateArray().Select(id => id.GetString()));
    }

    internal static async Task<(string Id, long Version)> AddShopping(HttpClient browser, Guid household, string name)
    {
        using var response = await browser.PostAsJsonAsync(Shopping(household), new { name, completed = false });
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        var item = await response.Content.ReadFromJsonAsync<JsonElement>();
        return (item.GetProperty("id").GetString()!, item.GetProperty("version").GetInt64());
    }

    /// <summary>Checks the item off, which bumps its version.</summary>
    internal static async Task<(string Id, long Version)> Toggle(HttpClient browser, Guid household, (string Id, long Version) item,
        string name)
    {
        using var response = await browser.PutAsJsonAsync($"{Shopping(household)}/item?id={item.Id}",
            new { name, completed = true, version = item.Version });
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        return (item.Id, (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("version").GetInt64());
    }

    private static object Item((string Id, long Version) item) => new { shoppingItemId = item.Id, shoppingItemVersion = item.Version };

    private static Task<HttpResponseMessage> Convert(HttpClient client, Guid household, object[] items) =>
        client.PostAsJsonAsync(Path(household), new { items });

    private static string Path(Guid household) => $"/api/households/{household}/shopping/convert-to-inventory";
    internal static string Shopping(Guid household) => $"/api/households/{household}/shopping";
    internal static string Inventory(Guid household) => $"/api/households/{household}/inventory";
}
