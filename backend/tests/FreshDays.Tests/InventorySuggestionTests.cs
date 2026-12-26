using Xunit;

namespace FreshDays.Tests;

public class InventorySuggestionTests
{
    [Theory]
    [InlineData("2026-12-01T00:00:00.000Z", "2026-12-02", 1)]
    [InlineData("2026-12-01T00:00:00.000Z", "2028-11-30", 730)]
    [InlineData("2026-12-01T00:00:00.000Z", "2026-12-01", null)]
    [InlineData("2026-12-01T00:00:00.000Z", "2026-11-30", null)]
    [InlineData("2026-12-01T00:00:00.000Z", "2028-12-01", null)]
    [InlineData(null, "2026-12-08", null)]
    [InlineData("yesterday", "2026-12-08", null)]
    [InlineData("2026-12-01T00:00:00.000Z", null, null)]
    [InlineData("2026-12-01T00:00:00.000Z", "2026-02-30", null)]
    [InlineData("2026-12-01T00:00:00.000Z", "2026/12/08", null)]
    // Added at 2026-12-02 00:30 Taipei: the shelf life counts from the Taipei date, not the UTC one.
    [InlineData("2026-12-01T16:30:00.000Z", "2026-12-03", 1)]
    [InlineData("2026-12-01T15:59:59.999Z", "2026-12-03", 2)]
    // Dates without a time or offset are read as UTC, like the frontend's ISO strings.
    [InlineData("2026-12-01", "2026-12-08", 7)]
    [InlineData("2026-12-01T10:00:00+08:00", "2026-12-08", 7)]
    [InlineData("2026-12-01 10:00:00", "2026-12-08", 7)]
    // Without an explicit leading yyyy-MM-dd date the creation day is unknown, so no shelf life is derived (a time
    // alone would otherwise be dated with the real system date).
    [InlineData("12:00", "2028-06-01", null)]
    [InlineData("T12:00:00Z", "2028-06-01", null)]
    [InlineData("12:00:00.000Z", "2028-06-01", null)]
    [InlineData("12/01/2026 00:00", "2026-12-08", null)]
    [InlineData("Dec 1, 2026", "2026-12-08", null)]
    [InlineData("2026-12-1T00:00:00Z", "2026-12-08", null)]
    [InlineData("2026-13-01T00:00:00Z", "2026-12-08", null)]
    [InlineData("", "2026-12-08", null)]
    // A creation moment whose Taipei date would pass 9999-12-31 has no shelf life instead of throwing.
    [InlineData("9999-12-31T20:00:00Z", "9999-12-31", null)]
    [InlineData("9999-12-31T16:00:00Z", "9999-12-31", null)]
    [InlineData("9999-12-31T15:59:59.9999999Z", "9999-12-31", null)]
    [InlineData("9999-12-30T15:59:59Z", "9999-12-31", 1)]
    [InlineData("9999-12-31T23:00:00+08:00", "9999-12-31", null)]
    public void HistoryShelfLifeIsTrustedOnlyFromOneTo730Days(string? createdAt, string? expiresAt, int? days)
    {
        Assert.Equal(730, InventorySuggestions.MaxHistoryShelfLifeDays);
        Assert.Equal(days, InventorySuggestions.ShelfLife(expiresAt, createdAt));
    }

    [Theory]
    [InlineData("2026-12-01T20:00:00Z", "2026-12-01T20:00:00Z")]
    [InlineData("2026-12-02T01:00:00+08:00", "2026-12-01T17:00:00Z")]
    [InlineData("2026-12-01", "2026-12-01T00:00:00Z")]
    [InlineData("9999-12-31T20:00:00Z", "9999-12-31T20:00:00Z")]
    [InlineData("soon", null)]
    [InlineData("12:00", null)]
    [InlineData("2026-12-1T00:00:00Z", null)]
    [InlineData("2026-12-01Tnoon", null)]
    [InlineData("0001-01-01T00:00:00+08:00", null)]
    [InlineData(null, null)]
    public void CreationMomentsNeedALeadingDateAndAreReadAsInstants(string? createdAt, string? utc)
    {
        Assert.Equal(utc is null ? null : DateTimeOffset.Parse(utc, System.Globalization.CultureInfo.InvariantCulture),
            InventorySuggestions.CreatedAt(createdAt));
    }

    [Theory]
    // Dairy, eggs, tofu and soy milk.
    [InlineData("全脂鮮奶", "fridge", "dairy", 7)]
    [InlineData("林鳳營鮮乳", "fridge", "dairy", 7)]
    [InlineData("希臘優格", "fridge", "dairy", 14)]
    [InlineData("切達起司片", "fridge", "dairy", 30)]
    [InlineData("無鹽奶油", "fridge", "dairy", 30)]
    [InlineData("洗選雞蛋", "fridge", "protein", 21)]
    [InlineData("茶葉蛋", "fridge", "protein", 21)]
    [InlineData("嫩豆腐", "fridge", "protein", 3)]
    [InlineData("無糖豆漿", "fridge", "protein", 5)]
    // Vegetables.
    [InlineData("高麗菜", "fridge", "vegetable", 7)]
    [InlineData("菠菜", "fridge", "vegetable", 3)]
    [InlineData("油菜", "fridge", "vegetable", 3)]
    [InlineData("綠豆芽", "fridge", "vegetable", 3)]
    [InlineData("紅蘿蔔", "fridge", "vegetable", 14)]
    [InlineData("玉米", "fridge", "vegetable", 5)]
    [InlineData("馬鈴薯", "pantry", "vegetable", 30)]
    [InlineData("洋蔥", "pantry", "vegetable", 30)]
    [InlineData("台農地瓜", "pantry", "vegetable", 21)]
    // Fruit.
    [InlineData("富士蘋果", "fridge", "fruit", 14)]
    [InlineData("香蕉", "pantry", "fruit", 5)]
    [InlineData("鳳梨", "fridge", "fruit", 5)]
    [InlineData("草莓", "fridge", "fruit", 3)]
    // Meat and seafood.
    [InlineData("豬五花肉片", "fridge", "protein", 2)]
    [InlineData("牛肉", "fridge", "protein", 2)]
    [InlineData("去骨雞腿排", "fridge", "protein", 2)]
    [InlineData("培根", "fridge", "protein", 7)]
    [InlineData("鮭魚切片", "fridge", "protein", 2)]
    [InlineData("白蝦", "fridge", "protein", 1)]
    [InlineData("蛤蜊", "fridge", "protein", 1)]
    // Frozen food.
    [InlineData("冷凍水餃", "freezer", "staple", 90)]
    [InlineData("高麗菜水餃", "freezer", "staple", 90)]
    [InlineData("火鍋料", "freezer", "protein", 90)]
    [InlineData("貢丸", "freezer", "protein", 90)]
    [InlineData("香草冰淇淋", "freezer", "dairy", 180)]
    [InlineData("冷凍薯條", "freezer", "other", 90)]
    [InlineData("冷凍蝦仁", "freezer", "protein", 90)]
    [InlineData("冷凍豬肉片", "freezer", "protein", 90)]
    [InlineData("冷凍芒果", "freezer", "fruit", 90)]
    [InlineData("冷凍冰淇淋", "freezer", "dairy", 180)]
    // Bread, rice, noodles and dry goods.
    [InlineData("全麥吐司", "pantry", "staple", 4)]
    [InlineData("菠蘿麵包", "pantry", "staple", 3)]
    [InlineData("池上米", "pantry", "staple", 180)]
    [InlineData("玉米濃湯", "fridge", "vegetable", 5)]
    [InlineData("關廟麵條", "pantry", "staple", 180)]
    [InlineData("義大利麵", "pantry", "staple", 365)]
    [InlineData("冬粉", "pantry", "staple", 365)]
    // Seasoning.
    [InlineData("醬油", "pantry", "seasoning", 365)]
    [InlineData("沙拉油", "pantry", "seasoning", 365)]
    [InlineData("米酒", "pantry", "seasoning", 365)]
    [InlineData("海鹽", "pantry", "seasoning", 730)]
    [InlineData("番茄醬", "fridge", "seasoning", 180)]
    // Drinks, tea and coffee.
    [InlineData("柳橙汁", "fridge", "other", 7)]
    [InlineData("蘋果汁", "fridge", "other", 7)]
    [InlineData("100%果汁", "fridge", "other", 7)]
    [InlineData("珍珠奶茶", "fridge", "other", 7)]
    [InlineData("鮮奶茶", "fridge", "other", 7)]
    [InlineData("無糖綠茶", "pantry", "other", 180)]
    [InlineData("烏龍茶葉", "pantry", "other", 365)]
    [InlineData("罐裝咖啡", "pantry", "other", 180)]
    [InlineData("可樂", "pantry", "other", 180)]
    // Keywords ignore case.
    [InlineData("Organic MILK", "fridge", "dairy", 7)]
    [InlineData("Eggplant", "fridge", "vegetable", 5)]
    [InlineData("a菜", "fridge", "vegetable", 3)]
    public void PresetsPreferTheMostSpecificKeyword(string name, string location, string category, int days)
    {
        var preset = InventoryPresets.Match(name);

        Assert.NotNull(preset);
        Assert.Equal((location, category, days), (preset.Location, preset.Category, preset.Days));
    }

    [Theory]
    // English keywords match whole words, plural s or es included, and ignore case.
    [InlineData("Free-range eggs", "fridge", "protein", 21)]
    [InlineData("EGG", "fridge", "protein", 21)]
    [InlineData("Brown rice", "pantry", "staple", 180)]
    [InlineData("rice,egg", "fridge", "protein", 21)]
    [InlineData("Eggplants", "fridge", "vegetable", 5)]
    [InlineData("Cheddar cheeses", "fridge", "dairy", 30)]
    [InlineData("Frozen fishes", "fridge", "protein", 2)]
    [InlineData("Vanilla ice cream", "freezer", "dairy", 180)]
    [InlineData("2L milk", "fridge", "dairy", 7)]
    [InlineData("milk布丁", "fridge", "dairy", 7)]
    // A later whole word still matches after an earlier embedded one.
    [InlineData("veggies & eggs", "fridge", "protein", 21)]
    [InlineData("licorice rice", "pantry", "staple", 180)]
    // Chinese keywords still match inside longer names, including next to English words.
    [InlineData("Organic雞蛋", "fridge", "protein", 21)]
    [InlineData("有機A菜", "fridge", "vegetable", 3)]
    public void EnglishKeywordsMatchWholeWordsOnly(string name, string location, string category, int days)
    {
        var preset = InventoryPresets.Match(name);

        Assert.NotNull(preset);
        Assert.Equal((location, category, days), (preset.Location, preset.Category, preset.Days));
    }

    [Theory]
    [InlineData("veggies")]
    [InlineData("Licorice")]
    [InlineData("Eggnog")]
    [InlineData("Buttermilks")]
    [InlineData("Saltines")]
    [InlineData("Fishy")]
    [InlineData("eggsy")]
    [InlineData("Eggesy")]
    [InlineData("Applesauce")]
    [InlineData("Pineapple")]
    public void EnglishKeywordsInsideOtherWordsMatchNoPreset(string name) => Assert.Null(InventoryPresets.Match(name));

    [Theory]
    [InlineData("eggy", "egg", -1)]
    [InlineData("egg eggy", "egg", 0)]
    [InlineData("eggy egg", "egg", 5)]
    [InlineData("veggies", "egg", -1)]
    [InlineData("eggs", "egg", 0)]
    [InlineData("egges", "egg", 0)]
    [InlineData("eggses", "egg", -1)]
    [InlineData("", "egg", -1)]
    [InlineData("eg", "egg", -1)]
    [InlineData("BA菜", "A菜", -1)]
    [InlineData("雞蛋蛋", "蛋", 2)]
    public void LastMatchFindsTheLastWholeWordOccurrence(string name, string keyword, int at) =>
        Assert.Equal(at, InventoryPresets.LastMatch(name, keyword));

    [Fact]
    public void HistoryWhitespaceIsExactlyWhatTrimRemoves()
    {
        Assert.All(InventorySuggestions.Whitespace, character => Assert.True(char.IsWhiteSpace(character)));
        Assert.Equal(string.Empty, InventorySuggestions.Whitespace.Trim());
        foreach (var character in "\t\n\v\f\r \u0085\u00a0\u1680\u2000\u200a\u2028\u2029\u202f\u205f\u3000")
            Assert.Contains(character, InventorySuggestions.Whitespace);
        Assert.DoesNotContain('\0', InventorySuggestions.Whitespace);
        Assert.DoesNotContain('\u200b', InventorySuggestions.Whitespace);
    }

    [Theory]
    [InlineData("神秘食物")]
    [InlineData("電池")]
    [InlineData("Widget")]
    public void UnknownNamesMatchNoPreset(string name) => Assert.Null(InventoryPresets.Match(name));

    [Fact]
    public void EveryPresetUsesTheAppsLocationsAndCategoriesWithUniqueKeywords()
    {
        string[] categories = ["vegetable", "fruit", "protein", "dairy", "staple", "seasoning", "other"];
        Assert.All(InventoryPresets.All, preset =>
        {
            Assert.Contains(preset.Location, InventoryRules.Locations);
            Assert.Contains(preset.Category, categories);
            Assert.InRange(preset.Days, 1, InventorySuggestions.MaxHistoryShelfLifeDays);
            Assert.False(string.IsNullOrWhiteSpace(preset.Keyword));
        });
        var keywords = InventoryPresets.All.Select(preset => preset.Keyword.ToLowerInvariant()).ToArray();
        Assert.Equal(keywords.Length, keywords.Distinct().Count());
    }

    [Fact]
    public void NameListsMustHoldOneToFiftyNonBlankNames()
    {
        Assert.Null(InventorySuggestions.Problem(["鮮奶"]));
        Assert.Null(InventorySuggestions.Problem(Enumerable.Repeat("鮮奶", 50).ToArray()));
        Assert.NotNull(InventorySuggestions.Problem(null));
        Assert.NotNull(InventorySuggestions.Problem([]));
        Assert.NotNull(InventorySuggestions.Problem(Enumerable.Repeat("鮮奶", 51).ToArray()));
        Assert.NotNull(InventorySuggestions.Problem(["鮮奶", null]));
        Assert.NotNull(InventorySuggestions.Problem(["鮮奶", " "]));
        Assert.NotNull(InventorySuggestions.Problem(["鮮\0奶"]));
    }
}
