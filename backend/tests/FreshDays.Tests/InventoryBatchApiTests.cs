using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Xunit;
using static FreshDays.Tests.RecognitionTestKit;

namespace FreshDays.Tests;

public class InventoryBatchApiTests
{
    private static readonly object Eggs = new
    {
        name = " 雞蛋 ", quantity = 2, unit = "盒", location = "fridge", category = "protein", expiresAt = "2027-01-23",
    };

    private static readonly object Bananas = new
    {
        name = "香蕉", quantity = 2.5, unit = "份", location = "pantry", category = "fruit", expiresAt = (string?)null,
    };

    [Fact]
    public async Task ABatchSavesEveryItemAsGivenInOneStep()
    {
        await using var kit = await Create(apiKey: null);
        var (browser, household) = await kit.Owner();
        // Same-named stock and the shopping list are left alone.
        using var existing = await browser.PostAsJsonAsync(Path(household), new { name = "雞蛋", quantity = 1, unit = "盒" });
        existing.EnsureSuccessStatusCode();
        using var shopping = await browser.PostAsJsonAsync($"/api/households/{household}/shopping", new { name = "雞蛋", completed = true });
        shopping.EnsureSuccessStatusCode();
        kit.Clock.Now = McpTestHarness.Start.AddMinutes(5);
        var requestId = Guid.NewGuid();

        using var response = await Batch(browser, household, new { requestId, items = new[] { Eggs, Bananas, Eggs } });

        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        var body = await Body(response);
        Assert.Equal(["requestId", "createdInventoryItems"], body.EnumerateObject().Select(property => property.Name));
        Assert.Equal(requestId.ToString("D"), body.GetProperty("requestId").GetString());
        var created = body.GetProperty("createdInventoryItems").EnumerateArray().ToArray();
        Assert.Equal(3, created.Length);
        AssertCreated(created[0], "雞蛋", 2, "盒", "fridge", "protein", "2027-01-23");
        AssertCreated(created[1], "香蕉", 2.5, "份", "pantry", "fruit", null);
        AssertCreated(created[2], "雞蛋", 2, "盒", "fridge", "protein", "2027-01-23");
        Assert.Equal(3, created.Select(item => item.GetProperty("id").GetString()).Distinct().Count());
        Assert.All(created, item => Assert.False(item.TryGetProperty("batchSave", out _)));

        var inventory = await browser.GetFromJsonAsync<JsonElement>(Path(household));
        Assert.Equal(4, inventory.GetArrayLength());
        var shoppingList = await browser.GetFromJsonAsync<JsonElement>($"/api/households/{household}/shopping");
        Assert.Equal(1, shoppingList.GetArrayLength());
        // The retry record lives in each new row's existing extra JSON.
        var records = await kit.Harness.Scalar<string>("""
            SELECT jsonb_agg(extra->'batchSave' ORDER BY (extra->'batchSave'->>'index')::int)::text
            FROM inventory_items WHERE extra ? 'batchSave'
            """);
        var saved = JsonDocument.Parse(records!).RootElement.EnumerateArray().ToArray();
        Assert.Equal([0, 1, 2], saved.Select(record => record.GetProperty("index").GetInt32()));
        Assert.All(saved, record =>
        {
            Assert.Equal(["hash", "index", "requestId"], record.EnumerateObject().Select(property => property.Name).Order());
            Assert.Equal(requestId.ToString("D"), record.GetProperty("requestId").GetString());
            Assert.Matches("^[0-9a-f]{64}$", record.GetProperty("hash").GetString());
        });
        Assert.Single(saved.Select(record => record.GetProperty("hash").GetString()).Distinct());
    }

    [Fact]
    public async Task ARetryReturnsTheItemsStillSavedAndDifferentContentConflicts()
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        var requestId = Guid.NewGuid();
        var request = new { requestId, items = new[] { Eggs, Bananas } };
        using var first = await Batch(browser, household, request);
        var created = (await Body(first)).GetProperty("createdInventoryItems").EnumerateArray().ToArray();

        using var retry = await Batch(browser, household, new { requestId = requestId.ToString("D").ToUpperInvariant(), request.items });

        Assert.Equal(HttpStatusCode.OK, retry.StatusCode);
        Assert.Equal(created.Select(item => item.GetRawText()),
            (await Body(retry)).GetProperty("createdInventoryItems").EnumerateArray().Select(item => item.GetRawText()));
        Assert.Equal(2L, await kit.Harness.Scalar<long>("SELECT count(*) FROM inventory_items"));

        // A deleted item is not created again; an edited one is returned as it is now.
        var eggs = created[0];
        using var deleted = await browser.DeleteAsync(Path(household,
            $"/item?id={eggs.GetProperty("id").GetString()}&version={eggs.GetProperty("version").GetInt64()}"));
        Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        var bananas = created[1];
        using var edited = await browser.PutAsJsonAsync(Path(household, $"/item?id={bananas.GetProperty("id").GetString()}"),
            new { name = "香蕉", quantity = 1, version = 1 });
        Assert.Equal(HttpStatusCode.OK, edited.StatusCode);
        using var later = await Batch(browser, household, request);
        Assert.Equal(HttpStatusCode.OK, later.StatusCode);
        var remaining = Assert.Single((await Body(later)).GetProperty("createdInventoryItems").EnumerateArray());
        Assert.Equal(bananas.GetProperty("id").GetString(), remaining.GetProperty("id").GetString());
        Assert.Equal(2, remaining.GetProperty("version").GetInt64());
        Assert.False(remaining.TryGetProperty("batchSave", out _));

        foreach (var changed in new object[]
                 {
                     new { requestId, items = new[] { Bananas } },
                     new { requestId, items = new[] { Eggs, Bananas, Eggs } },
                     new { requestId, items = new[] { Bananas, Eggs } },
                     new { requestId, items = new object[] { Eggs, new { name = "香蕉", quantity = 3, unit = "份", location = "pantry", category = "fruit", expiresAt = (string?)null } } },
                 })
        {
            using var conflict = await Batch(browser, household, changed);
            await AssertError(conflict, HttpStatusCode.Conflict, "request_conflict");
        }
        Assert.Equal(1L, await kit.Harness.Scalar<long>("SELECT count(*) FROM inventory_items"));

        // The request id only matters inside its household.
        var (neighbour, neighbourHousehold) = await kit.Owner("neighbour");
        using var elsewhere = await Batch(neighbour, neighbourHousehold, request);
        Assert.Equal(HttpStatusCode.Created, elsewhere.StatusCode);
    }

    [Fact]
    public async Task OrdinaryWritesCannotForgeOrEraseTheBatchRecord()
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        var requestId = Guid.NewGuid();
        var forged = new { requestId, index = 0, hash = "forged" };

        // A plain create carrying batchSave stores and returns none, so the batch below is new rather than a replay.
        using var plain = await browser.PostAsJsonAsync(Path(household),
            new { name = "牛奶", quantity = 1, unit = "瓶", batchSave = forged });
        Assert.Equal(HttpStatusCode.Created, plain.StatusCode);
        Assert.False((await Body(plain)).TryGetProperty("batchSave", out _));
        Assert.Equal(0L, await kit.Harness.Scalar<long>("SELECT count(*) FROM inventory_items WHERE extra ? 'batchSave'"));

        var request = new { requestId, items = new[] { Eggs, Bananas } };
        using var first = await Batch(browser, household, request);
        Assert.Equal(HttpStatusCode.Created, first.StatusCode);
        var created = (await Body(first)).GetProperty("createdInventoryItems").EnumerateArray().ToArray();
        Assert.Equal(2, created.Length);

        // Plain updates that clear or replace batchSave leave the record intact and never show it.
        foreach (var (item, batchSave) in new[] { (created[0], (object?)null), (created[1], new { requestId = Guid.NewGuid(), index = 9, hash = "x" }) })
        {
            using var edited = await browser.PutAsJsonAsync(Path(household, $"/item?id={item.GetProperty("id").GetString()}"),
                new { name = item.GetProperty("name").GetString(), version = 1, batchSave });
            Assert.Equal(HttpStatusCode.OK, edited.StatusCode);
            Assert.False((await Body(edited)).TryGetProperty("batchSave", out _));
        }
        Assert.Equal(2L, await kit.Harness.Scalar<long>(
            $"SELECT count(*) FROM inventory_items WHERE extra->'batchSave'->>'requestId' = '{requestId:D}'"));

        using var list = await browser.GetAsync(Path(household));
        var listed = (await Body(list)).EnumerateArray().ToArray();
        Assert.Equal(3, listed.Length);
        Assert.All(listed, item => Assert.False(item.TryGetProperty("batchSave", out _)));

        using var retry = await Batch(browser, household, request);
        Assert.Equal(HttpStatusCode.OK, retry.StatusCode);
        var replayed = (await Body(retry)).GetProperty("createdInventoryItems").EnumerateArray().ToArray();
        Assert.Equal(created.Select(item => item.GetProperty("id").GetString()), replayed.Select(item => item.GetProperty("id").GetString()));
        Assert.All(replayed, item => Assert.Equal(2, item.GetProperty("version").GetInt64()));
        Assert.All(replayed, item => Assert.False(item.TryGetProperty("batchSave", out _)));

        using var conflict = await Batch(browser, household, new { requestId, items = new[] { Bananas } });
        await AssertError(conflict, HttpStatusCode.Conflict, "request_conflict");
        Assert.Equal(3L, await kit.Harness.Scalar<long>("SELECT count(*) FROM inventory_items"));
    }

    [Fact]
    public async Task ConcurrentRetriesSaveOnce()
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        var request = new { requestId = Guid.NewGuid(), items = new[] { Eggs, Bananas } };

        var responses = await Task.WhenAll(Enumerable.Range(0, 6).Select(_ => Batch(browser, household, request)));

        Assert.Single(responses, response => response.StatusCode == HttpStatusCode.Created);
        Assert.Equal(5, responses.Count(response => response.StatusCode == HttpStatusCode.OK));
        var ids = await Task.WhenAll(responses.Select(async response => string.Join(",",
            (await Body(response)).GetProperty("createdInventoryItems").EnumerateArray().Select(item => item.GetProperty("id").GetString()))));
        Assert.Single(ids.Distinct());
        Assert.Equal(2L, await kit.Harness.Scalar<long>("SELECT count(*) FROM inventory_items"));
    }

    public static TheoryData<int, string> InvalidItems => new()
    {
        { 0, "1" },
        { 1, """{"quantity": 1, "unit": "盒", "location": "fridge", "category": "protein", "expiresAt": null}""" },
        { 1, """{"name": "  ", "quantity": 1, "unit": "盒", "location": "fridge", "category": "protein", "expiresAt": null}""" },
        { 1, """{"name": "LONG", "quantity": 1, "unit": "盒", "location": "fridge", "category": "protein", "expiresAt": null}""" },
        // 51 emoji are 102 UTF-16 code units: too long for InventoryRules, so Read rejects them too.
        { 1, """{"name": "EMOJI", "quantity": 1, "unit": "盒", "location": "fridge", "category": "protein", "expiresAt": null}""" },
        { 1, """{"name": "SURROGATE", "quantity": 1, "unit": "盒", "location": "fridge", "category": "protein", "expiresAt": null}""" },
        { 1, """{"name": "蛋", "unit": "盒", "location": "fridge", "category": "protein", "expiresAt": null}""" },
        { 1, """{"name": "蛋", "quantity": "1", "unit": "盒", "location": "fridge", "category": "protein", "expiresAt": null}""" },
        { 1, """{"name": "蛋", "quantity": 1e400, "unit": "盒", "location": "fridge", "category": "protein", "expiresAt": null}""" },
        { 1, """{"name": "蛋", "quantity": 1, "location": "fridge", "category": "protein", "expiresAt": null}""" },
        { 1, """{"name": "蛋", "quantity": 1, "unit": "盒", "category": "protein", "expiresAt": null}""" },
        { 1, """{"name": "蛋", "quantity": 1, "unit": "盒", "location": "fridge", "expiresAt": null}""" },
        { 1, """{"name": "蛋", "quantity": 1, "unit": "盒", "location": "fridge", "category": "protein"}""" },
        { 1, """{"name": "蛋", "quantity": 1, "unit": "盒", "location": "fridge", "category": "protein", "expiresAt": 20270101}""" },
        { 1, """{"name": "蛋", "quantity": 1, "unit": "盒", "location": "fridge", "category": "protein", "expiresAt": "SURROGATE"}""" },
        // Rules of InventoryStore.Add, checked while saving; the items before it are rolled back.
        { 1, """{"name": "蛋", "quantity": 0, "unit": "盒", "location": "fridge", "category": "protein", "expiresAt": null}""" },
        { 1, """{"name": "蛋", "quantity": 1, "unit": "盒", "location": "garage", "category": "protein", "expiresAt": null}""" },
        { 1, """{"name": "蛋", "quantity": 1, "unit": "盒", "location": "fridge", "category": "protein", "expiresAt": "2027-02-30"}""" },
        { 1, """{"name": "蛋", "quantity": 1, "unit": "盒\u0000", "location": "fridge", "category": "protein", "expiresAt": null}""" },
    };

    [Theory]
    [InlineData(50, true)]
    [InlineData(51, false)]
    public void ReadCountsNameLengthInUtf16CodeUnitsLikeInventoryRules(int emoji, bool valid)
    {
        var name = string.Concat(Enumerable.Repeat("🥚", emoji));
        using var item = JsonDocument.Parse(JsonSerializer.Serialize(new
        {
            name, quantity = 1, unit = "盒", location = "fridge", category = "protein", expiresAt = (string?)null,
        }));

        Assert.Equal(valid, InventoryBatch.Read(item.RootElement) is not null);
        Assert.Equal(valid, InventoryRules.Problem(item.RootElement) is null);
    }

    [Theory]
    [MemberData(nameof(InvalidItems))]
    public async Task AnInvalidItemRejectsTheWholeBatchAndNamesItsIndex(int index, string item)
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        item = item.Replace("LONG", new string('蛋', 101)).Replace("SURROGATE", "\\ud800")
            .Replace("EMOJI", string.Concat(Enumerable.Repeat("🥚", 51)));
        var valid = JsonSerializer.Serialize(Eggs);
        var items = index == 0 ? $"[{item}, {valid}]" : $"[{valid}, {item}, {valid}]";

        using var response = await Json(browser, Path(household, "/batch"),
            $$"""{"requestId": "{{Guid.NewGuid()}}", "items": {{items}}}""");

        await AssertError(response, HttpStatusCode.BadRequest, "invalid_request");
        Assert.Equal(index, (await Body(response)).GetProperty("index").GetInt32());
        Assert.Equal(0L, await kit.Harness.Scalar<long>("SELECT count(*) FROM inventory_items"));
    }

    [Theory]
    [InlineData("{")]
    [InlineData("[]")]
    [InlineData("""{"items": [ITEM]}""")]
    [InlineData("""{"requestId": 5, "items": [ITEM]}""")]
    [InlineData("""{"requestId": "not-a-uuid", "items": [ITEM]}""")]
    [InlineData("""{"requestId": "\ud800", "items": [ITEM]}""")]
    [InlineData("""{"requestId": "{8f0c2a8e-3d4b-4c55-9a61-2f7d8b9e6c10}", "items": [ITEM]}""")]
    [InlineData("""{"requestId": "8f0c2a8e-3d4b-4c55-9a61-2f7d8b9e6c10"}""")]
    [InlineData("""{"requestId": "8f0c2a8e-3d4b-4c55-9a61-2f7d8b9e6c10", "items": {}}""")]
    [InlineData("""{"requestId": "8f0c2a8e-3d4b-4c55-9a61-2f7d8b9e6c10", "items": []}""")]
    [InlineData("TOO_MANY")]
    public async Task MalformedRequestsAreInvalidWithoutAnIndex(string json)
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        json = json == "TOO_MANY"
            ? JsonSerializer.Serialize(new { requestId = Guid.NewGuid(), items = Enumerable.Repeat(Eggs, 51) })
            : json.Replace("ITEM", JsonSerializer.Serialize(Eggs));

        using var response = await Json(browser, Path(household, "/batch"), json);

        await AssertError(response, HttpStatusCode.BadRequest, "invalid_request");
        Assert.False((await Body(response)).TryGetProperty("index", out _));
        Assert.Equal(0L, await kit.Harness.Scalar<long>("SELECT count(*) FROM inventory_items"));
    }

    [Fact]
    public async Task FiftyItemsFitAndLargerRequestsAreRefused()
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();

        using var fifty = await Batch(browser, household, new { requestId = Guid.NewGuid(), items = Enumerable.Repeat(Eggs, 50) });
        Assert.Equal(HttpStatusCode.Created, fifty.StatusCode);

        var huge = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new
        {
            requestId = Guid.NewGuid(),
            items = new[] { new { name = "蛋", quantity = 1, unit = new string('盒', 400_000), location = "fridge", category = "protein", expiresAt = (string?)null } },
        }));
        Assert.True(huge.Length > 1024 * 1024);
        foreach (var streamed in new[] { false, true })
        {
            using var tooLarge = await Send(browser, Path(household, "/batch"), huge, "application/json", streamed);
            await AssertError(tooLarge, HttpStatusCode.RequestEntityTooLarge, "payload_too_large");
        }

        using var text = await Json(browser, Path(household, "/batch"), JsonSerializer.Serialize(new { requestId = Guid.NewGuid(), items = new[] { Eggs } }), "text/plain");
        await AssertError(text, HttpStatusCode.UnsupportedMediaType, "unsupported_media_type");
        Assert.Equal(50L, await kit.Harness.Scalar<long>("SELECT count(*) FROM inventory_items"));
    }

    private static void AssertCreated(JsonElement item, string name, double quantity, string unit, string location,
        string category, string? expiresAt)
    {
        Assert.Equal(name, item.GetProperty("name").GetString());
        Assert.Equal(quantity, item.GetProperty("quantity").GetDouble());
        Assert.Equal(unit, item.GetProperty("unit").GetString());
        Assert.Equal(location, item.GetProperty("location").GetString());
        Assert.Equal(category, item.GetProperty("category").GetString());
        Assert.Equal(expiresAt, item.TryGetProperty("expiresAt", out var date) ? date.GetString() : null);
        Assert.Equal("active", item.GetProperty("status").GetString());
        Assert.Equal("2026-12-21T02:05:00.000Z", item.GetProperty("createdAt").GetString());
        Assert.Equal(1, item.GetProperty("version").GetInt64());
    }
}
