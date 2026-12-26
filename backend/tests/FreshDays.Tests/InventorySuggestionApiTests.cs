using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Xunit;

namespace FreshDays.Tests;

public class InventorySuggestionApiTests
{
    [Fact]
    public async Task SuggestionsUseHouseholdHistoryThenPresetsThenNothingInInputOrder()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        // Household history beats the 鮮奶 preset, even when the latest record is used up.
        await Seed(harness, household, "a", "全脂鮮奶", """
            {"location": "fridge", "category": "dairy", "createdAt": "2026-11-01T00:00:00.000Z"}
            """, "\"2026-11-08\"");
        await Seed(harness, household, "b", " 全脂鮮奶 ", """
            {"location": "freezer", "category": "Frozen milk", "status": "consumed", "createdAt": "2026-12-01T02:00:00.000Z"}
            """, "\"2026-12-11\"");
        await Seed(harness, household, "c", "Oat Milk", """{"location": "pantry", "category": "drink"}""", null);
        // Another household's history is never consulted.
        using var outsider = await harness.Browser("outsider");
        var other = await McpTestHarness.CreateHousehold(outsider, "Office");
        await Seed(harness, other, "d", "高麗菜", """{"location": "pantry", "category": "secret"}""", null);

        using var response = await Post(browser, household, new
        {
            names = new[] { "高麗菜", "  全脂鮮奶\t", "神秘食物", "OAT MILK", "高麗菜" },
            baseDate = "2026-12-26",
        });

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        var suggestions = (await response.Content.ReadFromJsonAsync<JsonElement>()).EnumerateArray().ToArray();
        Assert.Equal(5, suggestions.Length);
        AssertSuggestion(suggestions[0], "高麗菜", "fridge", "vegetable", 7, "2027-01-02", "preset");
        AssertSuggestion(suggestions[1], "  全脂鮮奶\t", "freezer", "Frozen milk", 10, "2027-01-05", "history");
        AssertSuggestion(suggestions[2], "神秘食物", "fridge", "other", null, null, "none");
        AssertSuggestion(suggestions[3], "OAT MILK", "pantry", "drink", null, null, "history");
        Assert.Equal(suggestions[0].GetRawText(), suggestions[4].GetRawText());
        Assert.Equal(["name", "location", "category", "shelfLifeDays", "expiresAt", "source"],
            suggestions[2].EnumerateObject().Select(property => property.Name));
    }

    [Fact]
    public async Task TheLatestRecordByCreationTimeWinsAndRecordsWithoutOneComeLast()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        // Newest createdAt wins; equal createdAt falls back to id order; records without a string createdAt lose.
        await Seed(harness, household, "z-newest-later-id", "Tofu", """
            {"location": "pantry", "category": "late", "createdAt": "2026-12-10T00:00:00.000Z"}
            """, null);
        await Seed(harness, household, "a-newest-first-id", "tofu", """
            {"location": "freezer", "category": "first", "createdAt": "2026-12-10T00:00:00.000Z"}
            """, "\"2026-12-13\"");
        await Seed(harness, household, "0-older", "TOFU", """
            {"location": "fridge", "category": "old", "createdAt": "2026-12-09T00:00:00.000Z"}
            """, null);
        await Seed(harness, household, "0-undated", "Tofu", """{"location": "fridge", "category": "undated"}""", null);
        await Seed(harness, household, "0-odd-date", "Tofu", """
            {"location": "fridge", "category": "odd", "createdAt": {"at": "2030-01-01"}}
            """, null);
        await Seed(harness, household, "s-1-undated", "Soy milk", """{"location": "freezer", "category": "undated"}""", null);
        await Seed(harness, household, "s-0-undated", "Soy milk", """{"location": "pantry", "category": "first undated"}""", null);

        var suggestions = await Suggest(browser, household, ["Tofu", "Soy milk"], "2026-12-26");

        AssertSuggestion(suggestions[0], "Tofu", "freezer", "first", 3, "2026-12-29", "history");
        AssertSuggestion(suggestions[1], "Soy milk", "pantry", "first undated", null, null, "history");
    }

    [Fact]
    public async Task StoredAndRequestedNamesAreTrimmedOfTheSameUnicodeWhitespace()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        // NBSP, ideographic space, em space, narrow NBSP, line separator, next line and vertical tab around stored names.
        await Seed(harness, household, "a", "牛奶\u00a0", """{"location": "freezer", "category": "nbsp"}""", null);
        await Seed(harness, household, "b", "\u3000\u2003Oat Milk\u202f", """{"location": "pantry", "category": "spaces"}""", null);
        await Seed(harness, household, "c", "\u2028\u0085豆漿\v", """{"location": "pantry", "category": "separators"}""", null);
        // Whitespace inside a name is kept, so it is a different food.
        await Seed(harness, household, "d", "雞\u00a0蛋", """{"location": "pantry", "category": "inner"}""", null);

        var suggestions = await Suggest(browser, household, ["牛奶", "oat milk\u00a0", "\u3000豆漿", "雞蛋"], "2026-12-26");

        AssertSuggestion(suggestions[0], "牛奶", "freezer", "nbsp", null, null, "history");
        AssertSuggestion(suggestions[1], "oat milk\u00a0", "pantry", "spaces", null, null, "history");
        AssertSuggestion(suggestions[2], "\u3000豆漿", "pantry", "separators", null, null, "history");
        AssertSuggestion(suggestions[3], "雞蛋", "fridge", "protein", 21, "2027-01-16", "preset");
    }

    [Fact]
    public async Task RepeatedNamesShareOneHistoryPickAndKeepTheirPositions()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        await Seed(harness, household, "a-old", "Kimchi", """
            {"location": "pantry", "category": "old", "createdAt": "2026-12-01T00:00:00Z"}
            """, "\"2026-12-05\"");
        await Seed(harness, household, "b-new", " kimchi", """
            {"location": "freezer", "category": "new", "createdAt": "2026-12-02T00:00:00Z"}
            """, "\"2026-12-12\"");
        await Seed(harness, household, "c-new", "納豆", """{"location": "pantry", "category": "natto"}""", null);
        string[] names = ["Kimchi", "高麗菜", "KIMCHI ", "納豆", .. Enumerable.Repeat("kimchi", 45), "納豆"];

        var suggestions = await Suggest(browser, household, names, "2026-12-26");

        Assert.Equal(50, suggestions.Length);
        foreach (var index in new[] { 0, 2 }.Concat(Enumerable.Range(4, 45)))
            AssertSuggestion(suggestions[index], names[index], "freezer", "new", 10, "2027-01-05", "history");
        AssertSuggestion(suggestions[1], "高麗菜", "fridge", "vegetable", 7, "2027-01-02", "preset");
        AssertSuggestion(suggestions[3], "納豆", "pantry", "natto", null, null, "history");
        AssertSuggestion(suggestions[49], "納豆", "pantry", "natto", null, null, "history");
    }

    [Fact]
    public async Task CreationTimesAreComparedAsInstantsAndInvalidOnesComeLast()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        // 2026-12-02T01:00+08:00 is 2026-12-01T17:00Z: textually larger but three hours earlier than 20:00Z.
        await Seed(harness, household, "a-taipei", "Kimchi", """
            {"location": "pantry", "category": "taipei", "createdAt": "2026-12-02T01:00:00+08:00"}
            """, null);
        await Seed(harness, household, "b-utc", "Kimchi", """
            {"location": "freezer", "category": "utc", "createdAt": "2026-12-01T20:00:00Z"}
            """, "\"2026-12-05\"");
        // Malformed creation times, however they sort as text, never beat a valid one, whatever the id order.
        foreach (var (id, createdAt) in new[] { ("0-soon", "soon"), ("z-text", "zzzz"), ("0-time", "12:00"),
                     ("0-bad-day", "2026-13-01T00:00:00Z"), ("0-bad-time", "2026-12-31Tnoon"), ("0-empty", "") })
            await Seed(harness, household, id, "Kimchi", $$"""{"location": "fridge", "category": "{{id}}", "createdAt": "{{createdAt}}"}""", null);
        // Same instant written with different offsets: the lower id wins.
        await Seed(harness, household, "m-later-id", "Natto", """
            {"location": "pantry", "category": "later", "createdAt": "2026-12-01T00:00:00Z"}
            """, null);
        await Seed(harness, household, "l-first-id", "Natto", """
            {"location": "freezer", "category": "first", "createdAt": "2026-12-01T08:00:00+08:00"}
            """, null);
        // Only invalid creation times: the lowest id wins.
        await Seed(harness, household, "q-2", "Miso", """{"location": "pantry", "category": "second", "createdAt": "soon"}""", null);
        await Seed(harness, household, "q-1", "Miso", """{"location": "freezer", "category": "first", "createdAt": "later"}""", null);
        // A creation moment past the last Taipei date still answers, with an unknown shelf life.
        await Seed(harness, household, "far", "Honey", """
            {"location": "pantry", "category": "far", "createdAt": "9999-12-31T20:00:00Z"}
            """, "\"9999-12-31\"");

        var suggestions = await Suggest(browser, household, ["Kimchi", "Natto", "Miso", "Honey"], "2026-12-26");

        AssertSuggestion(suggestions[0], "Kimchi", "freezer", "utc", 3, "2026-12-29", "history");
        AssertSuggestion(suggestions[1], "Natto", "freezer", "first", null, null, "history");
        AssertSuggestion(suggestions[2], "Miso", "freezer", "first", null, null, "history");
        AssertSuggestion(suggestions[3], "Honey", "pantry", "far", null, null, "history");
    }

    [Fact]
    public async Task HistoryFallsBackToAppDefaultsAndDropsUntrustworthyShelfLives()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var created = "\"createdAt\": \"2026-12-01T00:00:00.000Z\"";
        await Seed(harness, household, "1", "One day", $$"""{{{created}}}""", "\"2026-12-02\"");
        await Seed(harness, household, "2", "Two years", $$"""{"location": "pantry", {{created}}}""", "\"2028-11-30\"");
        await Seed(harness, household, "3", "Same day", $$"""{"location": "garage", "category": 5, {{created}}}""", "\"2026-12-01\"");
        await Seed(harness, household, "4", "Before", $$"""{"location": false, "category": "", {{created}}}""", "\"2026-11-30\"");
        await Seed(harness, household, "5", "Too long", $$"""{{{created}}}""", "\"2028-12-01\"");
        await Seed(harness, household, "6", "Undated", "{}", "\"2026-12-08\"");
        await Seed(harness, household, "7", "Bad created", """{"createdAt": "soon"}""", "\"2026-12-08\"");
        await Seed(harness, household, "8", "No expiry", $$"""{{{created}}}""", "null");
        await Seed(harness, household, "9", "Bad expiry", $$"""{{{created}}}""", "\"2026-02-30\"");
        await Seed(harness, household, "10", "Number expiry", $$"""{{{created}}}""", "20261208");
        // 2026-12-02 00:30 in Taipei: the shelf life counts from the Taipei date.
        await Seed(harness, household, "11", "Late night", """{"createdAt": "2026-12-01T16:30:00.000Z"}""", "\"2026-12-03\"");
        // A time without a date must not be dated today.
        await Seed(harness, household, "12", "Time only", """{"createdAt": "12:00"}""", "\"2028-06-01\"");

        var suggestions = await Suggest(browser, household, ["One day", "Two years", "Same day", "Before", "Too long",
            "Undated", "Bad created", "No expiry", "Bad expiry", "Number expiry", "Late night", "Time only"], "2026-12-26");

        AssertSuggestion(suggestions[0], "One day", "fridge", "other", 1, "2026-12-27", "history");
        AssertSuggestion(suggestions[1], "Two years", "pantry", "other", 730, "2028-12-25", "history");
        AssertSuggestion(suggestions[2], "Same day", "fridge", "other", null, null, "history");
        AssertSuggestion(suggestions[3], "Before", "fridge", "other", null, null, "history");
        foreach (var suggestion in suggestions[4..10])
            AssertSuggestion(suggestion, suggestion.GetProperty("name").GetString()!, "fridge", "other", null, null, "history");
        AssertSuggestion(suggestions[10], "Late night", "fridge", "other", 1, "2026-12-27", "history");
        AssertSuggestion(suggestions[11], "Time only", "fridge", "other", null, null, "history");
    }

    [Fact]
    public async Task ExpiryDatesPastTheLastRepresentableDayAreLeftOutButShelfLivesAreKept()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        await Seed(harness, household, "jam", "自製果醬", """{"createdAt": "2026-11-01T00:00:00.000Z"}""", "\"2026-12-01\"");

        var last = await Suggest(browser, household, ["牛奶", "自製果醬", "電池"], "9999-12-31");
        AssertSuggestion(last[0], "牛奶", "fridge", "dairy", 7, null, "preset");
        AssertSuggestion(last[1], "自製果醬", "fridge", "other", 30, null, "history");
        AssertSuggestion(last[2], "電池", "fridge", "other", null, null, "none");
        var edge = await Suggest(browser, household, ["牛奶", "自製果醬"], "9999-12-24");
        AssertSuggestion(edge[0], "牛奶", "fridge", "dairy", 7, "9999-12-31", "preset");
        AssertSuggestion(edge[1], "自製果醬", "fridge", "other", 30, null, "history");
    }

    [Fact]
    public async Task TheBaseDateDefaultsToTodayInTaipei()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");

        Assert.Equal("2026-12-28", (await Suggest(browser, household, ["高麗菜"]))[0].GetProperty("expiresAt").GetString());
        harness.Clock.Now = new DateTimeOffset(2026, 12, 21, 16, 0, 0, TimeSpan.Zero); // 2026-12-22 00:00 Taipei
        Assert.Equal("2026-12-29", (await Suggest(browser, household, ["高麗菜"]))[0].GetProperty("expiresAt").GetString());
        using var nullDate = await browser.PostAsync(Path(household), Json("""{"names":["高麗菜"],"baseDate":null}"""));
        Assert.Equal("2026-12-29", (await nullDate.Content.ReadFromJsonAsync<JsonElement>())[0].GetProperty("expiresAt").GetString());
        Assert.Equal(50, (await Suggest(browser, household, Enumerable.Repeat("米", 50).ToArray())).Length);
    }

    [Fact]
    public async Task InvalidSuggestionRequestsAreRejected()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var tooMany = JsonSerializer.Serialize(new { names = Enumerable.Repeat("米", 51) });

        foreach (var body in new[]
                 {
                     "[", "[]", "\"米\"", "{}", """{"names":null}""", """{"names":"米"}""", """{"names":[]}""", tooMany,
                     """{"names":["米",1]}""", """{"names":["米",null]}""", """{"names":[" "]}""", """{"names":["米\u0000"]}""",
                     """{"names":["\uD800"]}""", """{"names":["米"],"baseDate":"2026/12/26"}""",
                     """{"names":["米"],"baseDate":"2026-02-30"}""", """{"names":["米"],"baseDate":" 2026-12-26"}""",
                     """{"names":["米"],"baseDate":20261226}""", """{"names":["米"],"baseDate":""}""",
                 })
        {
            using var response = await browser.PostAsync(Path(household), Json(body));
            Assert.True(HttpStatusCode.BadRequest == response.StatusCode, body);
        }
    }

    [Fact]
    public async Task SuggestionsRequireAMemberSessionFromTheSameOrigin()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        using var outsider = await harness.Browser("outsider");
        using var anonymous = harness.Anonymous();
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var body = new { names = new[] { "米" } };
        using var agent = await harness.Agent(browser, household);

        Assert.Equal(HttpStatusCode.Unauthorized, (await Post(anonymous, household, body)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await Post(agent, household, body)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await Post(outsider, household, body)).StatusCode);
        foreach (var site in new[] { "cross-site", "same-site" })
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, Path(household)) { Content = JsonContent.Create(body) };
            request.Headers.Add("Sec-Fetch-Site", site);
            Assert.Equal(HttpStatusCode.Unauthorized, (await browser.SendAsync(request)).StatusCode);
        }
        using var sameOrigin = new HttpRequestMessage(HttpMethod.Post, Path(household)) { Content = JsonContent.Create(body) };
        sameOrigin.Headers.Add("Sec-Fetch-Site", "same-origin");
        Assert.Equal(HttpStatusCode.OK, (await browser.SendAsync(sameOrigin)).StatusCode);
    }

    internal static async Task Seed(McpTestHarness harness, Guid household, string id, string name, string extra, string? expiresAt) =>
        await harness.Scalar<object>("""
            INSERT INTO inventory_items (household_id, id, name, position, expires_at, extra)
            VALUES (@household, @id, @name, 0, @expires::jsonb, @extra::jsonb)
            """, ("household", household), ("id", id), ("name", name), ("expires", (object?)expiresAt ?? DBNull.Value),
            ("extra", extra));

    internal static void AssertSuggestion(JsonElement suggestion, string name, string location, string category, int? days,
        string? expiresAt, string source)
    {
        Assert.Equal(name, suggestion.GetProperty("name").GetString());
        Assert.Equal(location, suggestion.GetProperty("location").GetString());
        Assert.Equal(category, suggestion.GetProperty("category").GetString());
        var shelfLife = suggestion.GetProperty("shelfLifeDays");
        Assert.Equal(days, shelfLife.ValueKind == JsonValueKind.Null ? null : shelfLife.GetInt32());
        Assert.Equal(expiresAt, suggestion.GetProperty("expiresAt").GetString());
        Assert.Equal(source, suggestion.GetProperty("source").GetString());
    }

    private static async Task<JsonElement[]> Suggest(HttpClient browser, Guid household, string[] names, string? baseDate = null)
    {
        using var response = await Post(browser, household, baseDate is null ? new { names } : new { names, baseDate });
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        return (await response.Content.ReadFromJsonAsync<JsonElement>()).EnumerateArray().ToArray();
    }

    private static Task<HttpResponseMessage> Post(HttpClient client, Guid household, object body) =>
        client.PostAsJsonAsync(Path(household), body);

    private static StringContent Json(string body) => new(body, Encoding.UTF8, "application/json");

    private static string Path(Guid household) => $"/api/households/{household}/inventory/suggestions";
}
