using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.Logging;
using Xunit;

namespace FreshDays.Tests;

public class RecipeApiTests
{
    // 2026-12-31 00:30 in Taipei, still 2026-12-30 in UTC.
    private static readonly DateTimeOffset TaipeiMidnight = new(2026, 12, 30, 16, 30, 0, TimeSpan.Zero);

    [Fact]
    public async Task RecommendationsFollowTheContractAndOnlyReadTheHousehold()
    {
        await using var harness = await McpTestHarness.Create();
        harness.Clock.Now = TaipeiMidnight;
        var logs = new CapturedLogs();
        await using var factory = harness.Factory.WithWebHostBuilder(builder => builder.ConfigureLogging(logs.Register));
        using var browser = factory.CreateClient(new WebApplicationFactoryClientOptions { BaseAddress = new("https://localhost") });
        (await harness.SignIn(browser, "owner")).EnsureSuccessStatusCode();
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        // Expiring pork; pork expired yesterday in Taipei (today in UTC) and used-up pork would both be picked first.
        await Seed(harness, household, "pork", "梅花肉片", "\"2027-01-01\"");
        await Seed(harness, household, "pork-old", "豬肉片", "\"2026-12-30\"");
        await Seed(harness, household, "pork-used", "豬肉絲", "\"2026-12-31\"", """{"status": "consumed"}""");
        await Seed(harness, household, "milk", "鮮奶", null);
        await Seed(harness, household, "mystery", "神秘食物", null);
        await Seed(harness, household, "garlic", "蒜頭", null);
        await SeedShopping(harness, household, "s-lettuce", "A菜", true);
        await SeedShopping(harness, household, "s-mei", "大陸妹 1把", false);
        await SeedShopping(harness, household, "s-pepper", "紅甜椒", false);
        await SeedShopping(harness, household, "s-pudding", "雞蛋布丁", false);
        using var outsider = await harness.Browser("outsider");
        var other = await McpTestHarness.CreateHousehold(outsider, "Office");
        await Seed(harness, other, "other-pork", "梅花肉片", "\"2026-12-31\"");
        await SeedShopping(harness, other, "other-greens", "青江菜", false);
        var active = await LastActive(harness, household);

        using var response = await browser.GetAsync(Path(household));

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        Assert.Equal("application/json", response.Content.Headers.ContentType?.MediaType);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(["mode", "date", "recipes"], Names(body));
        Assert.Equal("expiring", body.GetProperty("mode").GetString());
        Assert.Equal("2026-12-31", body.GetProperty("date").GetString());
        var recipes = body.GetProperty("recipes").EnumerateArray().ToArray();
        Assert.Equal(["greens-pork", "pepper-pork", "cabbage-pork"], recipes.Select(recipe => recipe.GetProperty("id").GetString()));
        Assert.All(recipes, recipe => Assert.Equal(["id", "title", "steps", "uses", "missing", "seasonings"], Names(recipe)));

        var greens = recipes[0];
        Assert.Equal("青菜炒肉絲", greens.GetProperty("title").GetString());
        Assert.Equal(4, greens.GetProperty("steps").GetArrayLength());
        Assert.All(greens.GetProperty("steps").EnumerateArray(), step => Assert.Equal(JsonValueKind.String, step.ValueKind));
        var use = Assert.Single(greens.GetProperty("uses").EnumerateArray());
        Assert.Equal(["inventoryId", "name", "expiresAt"], Names(use));
        Assert.Equal(("pork", "梅花肉片", "2027-01-01"),
            (use.GetProperty("inventoryId").GetString(), use.GetProperty("name").GetString(), use.GetProperty("expiresAt").GetString()));
        var missing = Assert.Single(greens.GetProperty("missing").EnumerateArray());
        Assert.Equal(["key", "name", "shoppingIds"], Names(missing));
        AssertMissing(missing, "leafy_greens", "青江菜", "s-lettuce", "s-mei");
        Assert.Equal(["醬油", "米酒", "太白粉", "食用油", "鹽", "蒜頭"],
            greens.GetProperty("seasonings").EnumerateArray().Select(seasoning => seasoning.GetString()));
        AssertMissing(recipes[1].GetProperty("missing")[0], "peppers", "青椒", "s-pepper");
        AssertMissing(recipes[2].GetProperty("missing")[0], "cabbage", "高麗菜");
        Assert.DoesNotContain("amount", await response.Content.ReadAsStringAsync());

        // Reading changes nothing, not even the household's last activity.
        Assert.Equal(active, await LastActive(harness, household));
        var message = Assert.Single(logs.Messages);
        Assert.Equal($"Recipe recommendations for household {household}: mode expiring, 5 active items, 3 matched, " +
            "1 excluded, 1 unmatched, 3 recipes", message);
        string[] names = ["梅花肉片", "豬肉片", "豬肉絲", "鮮奶", "神秘食物", "蒜頭", "A菜", "大陸妹", "紅甜椒", "雞蛋布丁", "青江菜"];
        Assert.DoesNotContain(logs.Messages.Concat(logs.Values), text => names.Any(text.Contains));
    }

    [Fact]
    public async Task MissingOrInvalidExpiryDatesAreOrdinaryStock()
    {
        await using var harness = await McpTestHarness.Create();
        harness.Clock.Now = TaipeiMidnight;
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");

        foreach (var expiry in new[] { null, "null", "20270101", "\"soon\"", "\"2027-02-30\"", "\"2027/01/01\"" })
        {
            await harness.Scalar<object>("DELETE FROM inventory_items WHERE household_id = @household", ("household", household));
            await Seed(harness, household, "egg", "雞蛋", expiry);

            var body = await browser.GetFromJsonAsync<JsonElement>(Path(household));

            Assert.Equal("pantry", body.GetProperty("mode").GetString());
            var recipe = Assert.Single(body.GetProperty("recipes").EnumerateArray());
            Assert.Equal("steamed-egg", recipe.GetProperty("id").GetString());
            var use = Assert.Single(recipe.GetProperty("uses").EnumerateArray());
            Assert.Equal(JsonValueKind.Null, use.GetProperty("expiresAt").ValueKind);
            Assert.Empty(recipe.GetProperty("missing").EnumerateArray());
        }
    }

    [Fact]
    public async Task AnEmptyHouseholdGetsNoRecipes()
    {
        await using var harness = await McpTestHarness.Create();
        using var browser = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");

        var body = await browser.GetFromJsonAsync<JsonElement>(Path(household));

        Assert.Equal("""{"mode":"none","date":"2026-12-21","recipes":[]}""", body.GetRawText());
    }

    [Fact]
    public async Task OnlySignedInMembersCanReadRecommendations()
    {
        await using var harness = await McpTestHarness.Create();
        using var owner = await harness.Browser("owner");
        var household = await McpTestHarness.CreateHousehold(owner, "Home");
        using var member = await harness.Browser("member");
        await McpTestHarness.Join(owner, member, household, "member@gmail.com");
        using var outsider = await harness.Browser("outsider");
        await McpTestHarness.CreateHousehold(outsider, "Office");
        using var anonymous = harness.Anonymous();

        Assert.Equal(HttpStatusCode.OK, (await member.GetAsync(Path(household))).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await outsider.GetAsync(Path(household))).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await owner.GetAsync(Path(Guid.NewGuid()))).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.GetAsync(Path(household))).StatusCode);
    }

    [Fact]
    public async Task PhaseOneHasNoRecommendations()
    {
        await using var database = new PostgresTestDatabase();
        await database.Initialize();
        await using var phaseOne = database.CreateFactory();
        using var paired = phaseOne.CreateClient();
        paired.DefaultRequestHeaders.Add("x-household-code", "test-code");

        Assert.Equal(HttpStatusCode.NotFound, (await paired.GetAsync(Path(Guid.NewGuid()))).StatusCode);
    }

    private static string Path(Guid household) => $"/api/households/{household}/recipes/recommendations";

    private static string[] Names(JsonElement element) => [.. element.EnumerateObject().Select(property => property.Name)];

    private static void AssertMissing(JsonElement missing, string key, string name, params string[] shoppingIds)
    {
        Assert.Equal(key, missing.GetProperty("key").GetString());
        Assert.Equal(name, missing.GetProperty("name").GetString());
        Assert.Equal(shoppingIds, missing.GetProperty("shoppingIds").EnumerateArray().Select(id => id.GetString()));
    }

    private static Task Seed(McpTestHarness harness, Guid household, string id, string name, string? expiresAt,
        string extra = """{"status": "active"}""") =>
        InventorySuggestionApiTests.Seed(harness, household, id, name, extra, expiresAt);

    private static Task SeedShopping(McpTestHarness harness, Guid household, string id, string name, bool completed) =>
        harness.Scalar<object>("""
            INSERT INTO shopping_items (household_id, id, name, position, completed)
            SELECT @household, @id, @name, COALESCE(MAX(position), 0) + 1, to_jsonb(@completed)
            FROM shopping_items WHERE household_id = @household
            """, ("household", household), ("id", id), ("name", name), ("completed", completed));

    private static Task<DateTime?> LastActive(McpTestHarness harness, Guid household) =>
        harness.Scalar<DateTime?>("SELECT last_active_at FROM households WHERE id = @household", ("household", household));

    /// <summary>The recommendation log, at Information whatever the configured levels are (CI sets Default=Error).</summary>
    private sealed class CapturedLogs : ILoggerProvider
    {
        private static readonly string Category = typeof(RecipeRecommender).FullName!;
        private readonly ConcurrentQueue<string> messages = new();
        private readonly ConcurrentQueue<string> values = new();

        public IReadOnlyCollection<string> Messages => messages;

        /// <summary>Every structured value logged, so a name could not hide outside the formatted message.</summary>
        public IReadOnlyCollection<string> Values => values;

        public void Register(ILoggingBuilder logging) => logging.AddProvider(this).AddFilter<CapturedLogs>(Category, LogLevel.Information);

        public ILogger CreateLogger(string categoryName) =>
            categoryName == Category ? new Logger(this) : Microsoft.Extensions.Logging.Abstractions.NullLogger.Instance;

        public void Dispose() { }

        private sealed class Logger(CapturedLogs logs) : ILogger
        {
            public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
            public bool IsEnabled(LogLevel logLevel) => true;

            public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
                Func<TState, Exception?, string> formatter)
            {
                logs.messages.Enqueue(formatter(state, exception));
                if (state is IEnumerable<KeyValuePair<string, object?>> pairs)
                    foreach (var pair in pairs)
                        logs.values.Enqueue($"{pair.Key}={pair.Value}");
            }
        }
    }
}
