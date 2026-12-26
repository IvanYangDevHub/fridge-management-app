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
    [InlineData("茶葉蛋", "fridge", "protein", 5)]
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
    // 冷凍 after the food is a storage label: the food keeps its category and at least 90 days.
    [InlineData("冰淇淋（冷凍）", "freezer", "dairy", 180)]
    [InlineData("雞胸肉（冷凍）", "freezer", "protein", 90)]
    [InlineData("雞胸肉冷凍", "freezer", "protein", 90)]
    [InlineData("水餃 冷凍", "freezer", "staple", 90)]
    [InlineData("冷凍", "freezer", "other", 90)]
    [InlineData("冷凍生麵條", "freezer", "staple", 90)]
    // Bread, rice, noodles and dry goods.
    [InlineData("全麥吐司", "pantry", "staple", 4)]
    [InlineData("菠蘿麵包", "pantry", "staple", 3)]
    [InlineData("池上米", "pantry", "staple", 180)]
    [InlineData("玉米濃湯", "fridge", "other", 2)]
    [InlineData("關廟麵條", "pantry", "staple", 180)]
    [InlineData("義大利麵", "pantry", "staple", 365)]
    [InlineData("冬粉", "pantry", "staple", 365)]
    [InlineData("麵線", "pantry", "staple", 180)]
    [InlineData("陽春麵條", "pantry", "staple", 180)]
    [InlineData("泡麵", "pantry", "staple", 180)]
    [InlineData("Pasta", "pantry", "staple", 365)]
    // Fresh or chilled noodles keep a few days in the fridge, never the dry noodles' months in the pantry.
    [InlineData("生鮮麵", "fridge", "staple", 3)]
    [InlineData("冷藏鮮麵", "fridge", "staple", 3)]
    [InlineData("生麵", "fridge", "staple", 3)]
    [InlineData("濕麵", "fridge", "staple", 3)]
    [InlineData("生麵條", "fridge", "staple", 3)]
    [InlineData("新鮮麵條", "fridge", "staple", 3)]
    [InlineData("冷藏麵條", "fridge", "staple", 3)]
    [InlineData("生鮮義大利麵", "fridge", "staple", 3)]
    [InlineData("Fresh pasta", "fridge", "staple", 3)]
    // Noodle soups and other noodle names may be cooked or fresh, so they only get a short fridge default.
    [InlineData("牛肉麵", "fridge", "staple", 2)]
    [InlineData("陽春麵", "fridge", "staple", 2)]
    [InlineData("拉麵", "fridge", "staple", 2)]
    [InlineData("麵", "fridge", "staple", 2)]
    // 乾麵 usually names a cooked noodle dish in Taiwan, so it gets the generic noodle default, not dry goods.
    [InlineData("乾麵", "fridge", "staple", 2)]
    [InlineData("麻醬乾麵", "fridge", "staple", 2)]
    [InlineData("乾麵條", "pantry", "staple", 180)]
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
    [InlineData("milk瓶裝", "fridge", "dairy", 7)]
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

    [Theory]
    [InlineData("蛋", 0)]
    [InlineData("洗選蛋", 2)]
    [InlineData("蛋 10入", 0)]
    [InlineData("蛋10入", 0)]
    [InlineData("蛋x12", 0)]
    [InlineData("蛋(大)", 0)]
    [InlineData("蛋糕", -1)]
    [InlineData("蛋黃酥", -1)]
    [InlineData("蛋糕蛋", 2)]
    [InlineData("蛋 蛋包飯", 0)]
    [InlineData("土蛋蛋包飯", -1)]
    public void WordEndKeywordsRejectAFollowingChineseCharacter(string name, int at) =>
        Assert.Equal(at, InventoryPresets.LastMatch(name, "蛋", endsWord: true));

    [Theory]
    // Raw eggs, including preserved and salted ones.
    [InlineData("蛋", "fridge", "protein", 21)]
    [InlineData("洗選蛋", "fridge", "protein", 21)]
    [InlineData("土雞蛋 10入", "fridge", "protein", 21)]
    [InlineData("鴨蛋", "fridge", "protein", 21)]
    [InlineData("皮蛋", "fridge", "protein", 21)]
    [InlineData("鹹蛋", "fridge", "protein", 21)]
    [InlineData("鹹蛋黃", "fridge", "protein", 21)]
    [InlineData("液蛋", "fridge", "protein", 21)]
    // Cooked eggs keep a few days only.
    [InlineData("茶葉蛋", "fridge", "protein", 5)]
    [InlineData("滷蛋", "fridge", "protein", 5)]
    [InlineData("水煮蛋", "fridge", "protein", 5)]
    [InlineData("溏心蛋", "fridge", "protein", 5)]
    [InlineData("糖心蛋", "fridge", "protein", 5)]
    [InlineData("淡水鐵蛋", "fridge", "protein", 5)]
    [InlineData("厚蛋燒", "fridge", "protein", 5)]
    [InlineData("Hard-boiled eggs", "fridge", "protein", 5)]
    [InlineData("Tea egg", "fridge", "protein", 5)]
    [InlineData("茶碗蒸", "fridge", "protein", 2)]
    // Egg compounds that are not eggs.
    [InlineData("蛋糕", "fridge", "other", 3)]
    [InlineData("雞蛋糕", "fridge", "other", 3)]
    [InlineData("葡式蛋塔", "fridge", "other", 3)]
    [InlineData("雞蛋布丁", "fridge", "dairy", 5)]
    [InlineData("蛋捲", "pantry", "other", 60)]
    [InlineData("蛋卷", "pantry", "other", 60)]
    [InlineData("蛋黃酥", "pantry", "other", 7)]
    [InlineData("蛋糕粉", "pantry", "staple", 180)]
    [InlineData("鬆餅粉", "pantry", "staple", 180)]
    [InlineData("蛋餅皮", "freezer", "staple", 90)]
    [InlineData("雞蛋豆腐", "fridge", "protein", 3)]
    [InlineData("皮蛋豆腐", "fridge", "protein", 3)]
    // Short keywords inside names of other foods.
    [InlineData("油條", "pantry", "staple", 2)]
    [InlineData("油飯", "fridge", "staple", 3)]
    [InlineData("油麵", "fridge", "staple", 5)]
    [InlineData("油雞", "fridge", "protein", 2)]
    [InlineData("油豆腐", "fridge", "protein", 3)]
    [InlineData("蔥油餅", "freezer", "staple", 90)]
    [InlineData("蔥抓餅", "freezer", "staple", 90)]
    [InlineData("油蔥酥", "pantry", "seasoning", 180)]
    [InlineData("紅蔥頭", "pantry", "vegetable", 30)]
    [InlineData("照燒醬汁", "fridge", "seasoning", 30)]
    [InlineData("涼麵", "fridge", "staple", 2)]
    [InlineData("麵包粉", "pantry", "staple", 180)]
    [InlineData("米血", "fridge", "other", 5)]
    [InlineData("米漿", "fridge", "other", 3)]
    [InlineData("米糕", "fridge", "staple", 3)]
    [InlineData("米苔目", "fridge", "staple", 3)]
    [InlineData("蝦米", "fridge", "protein", 90)]
    [InlineData("蝦皮", "fridge", "protein", 90)]
    [InlineData("蝦餅", "pantry", "other", 180)]
    [InlineData("小魚乾", "fridge", "protein", 90)]
    [InlineData("魚露", "pantry", "seasoning", 365)]
    [InlineData("肉鬆魚鬆", "pantry", "other", 60)]
    [InlineData("鮪魚罐頭", "pantry", "other", 365)]
    [InlineData("鳳梨酥", "pantry", "other", 7)]
    [InlineData("酪梨", "pantry", "fruit", 5)]
    [InlineData("蒜苗", "fridge", "vegetable", 3)]
    [InlineData("青蒜", "fridge", "vegetable", 3)]
    [InlineData("蒜泥", "fridge", "seasoning", 7)]
    [InlineData("蒜頭", "pantry", "vegetable", 30)]
    [InlineData("薑黃粉", "pantry", "seasoning", 365)]
    [InlineData("老薑", "fridge", "vegetable", 14)]
    [InlineData("茶樹菇", "fridge", "vegetable", 5)]
    [InlineData("巧克力餅乾", "pantry", "other", 180)]
    public void CompoundNamesMatchTheirOwnFoodNotAShortKeyword(string name, string location, string category, int days)
    {
        var preset = InventoryPresets.Match(name);

        Assert.NotNull(preset);
        Assert.Equal((location, category, days), (preset.Location, preset.Category, preset.Days));
    }

    [Theory]
    // Dietary labels after the food, in or out of brackets, do not turn it into sugar, salt or oil.
    [InlineData("牛奶（無糖）", "fridge", "dairy", 7)]
    [InlineData("牛奶無糖", "fridge", "dairy", 7)]
    [InlineData("牛奶(低脂)", "fridge", "dairy", 7)]
    [InlineData("脫脂牛奶", "fridge", "dairy", 7)]
    [InlineData("豆漿（無糖）", "fridge", "protein", 5)]
    [InlineData("豆漿 微糖", "fridge", "protein", 5)]
    [InlineData("豆漿(半糖)", "fridge", "protein", 5)]
    [InlineData("優格（低糖）", "fridge", "dairy", 14)]
    [InlineData("優格少糖", "fridge", "dairy", 14)]
    [InlineData("優格減糖減糖", "fridge", "dairy", 14)]
    [InlineData("吐司（無鹽）", "pantry", "staple", 4)]
    [InlineData("雞胸肉低鹽", "fridge", "protein", 2)]
    [InlineData("鮪魚罐頭(少鹽)", "pantry", "other", 365)]
    [InlineData("豆腐減鹽", "fridge", "protein", 3)]
    [InlineData("雞蛋（無油）", "fridge", "protein", 21)]
    [InlineData("Milk (sugar-free)", "fridge", "dairy", 7)]
    [InlineData("Yogurt LOW SUGAR", "fridge", "dairy", 14)]
    // Labels leave the seasoning they describe, and real sugar, salt and oil, alone.
    [InlineData("無鹽奶油", "fridge", "dairy", 30)]
    [InlineData("減鹽醬油", "pantry", "seasoning", 365)]
    [InlineData("糖", "pantry", "seasoning", 730)]
    [InlineData("鹽", "pantry", "seasoning", 730)]
    [InlineData("砂糖", "pantry", "seasoning", 730)]
    [InlineData("冰糖", "pantry", "seasoning", 730)]
    [InlineData("海鹽", "pantry", "seasoning", 730)]
    [InlineData("沙拉油", "pantry", "seasoning", 365)]
    [InlineData("sugar", "pantry", "seasoning", 730)]
    public void DietaryLabelsDoNotOverrideTheFood(string name, string location, string category, int days)
    {
        var preset = InventoryPresets.Match(name);

        Assert.NotNull(preset);
        Assert.Equal((location, category, days), (preset.Location, preset.Category, preset.Days));
    }

    [Theory]
    [InlineData("無糖")]
    [InlineData("（低鹽）")]
    [InlineData("No Sugar")]
    public void DietaryLabelsAloneMatchNoPreset(string name) => Assert.Null(InventoryPresets.Match(name));

    [Theory]
    [InlineData("牛奶（無糖）", "牛奶（  ）")]
    [InlineData("低脂無糖豆漿", "    豆漿")]
    [InlineData("Milk SUGAR FREE", "Milk           ")]
    [InlineData("砂糖", "砂糖")]
    public void WithoutDietaryLabelsBlanksOnlyTheLabels(string name, string expected) =>
        Assert.Equal(expected, InventoryPresets.WithoutDietaryLabels(name));

    [Theory]
    [InlineData("蛋白粉")]
    public void BareEggBeforeAnotherFoodMatchesNoPreset(string name) => Assert.Null(InventoryPresets.Match(name));

    [Theory]
    // Rice noodles and glass noodles labelled fresh or chilled keep a few days in the fridge like other fresh noodles.
    [InlineData("米粉", "pantry", "staple", 365)]
    [InlineData("新竹米粉", "pantry", "staple", 365)]
    [InlineData("冷藏米粉", "fridge", "staple", 3)]
    [InlineData("新鮮米粉", "fridge", "staple", 3)]
    [InlineData("生鮮冬粉", "fridge", "staple", 3)]
    [InlineData("冷藏冬粉", "fridge", "staple", 3)]
    [InlineData("Rice noodles", "pantry", "staple", 365)]
    [InlineData("Fresh rice noodles", "fridge", "staple", 3)]
    [InlineData("Chilled pasta", "fridge", "staple", 3)]
    [InlineData("冷凍米粉", "freezer", "staple", 90)]
    [InlineData("冷凍義大利麵", "freezer", "staple", 90)]
    // Cooked or prepared starches are dishes: a cooking word or another perishable food before the starch.
    [InlineData("炒米粉", "fridge", "staple", 2)]
    [InlineData("米粉湯", "fridge", "other", 2)]
    [InlineData("牛肉米粉", "fridge", "staple", 2)]
    [InlineData("蚵仔麵線", "fridge", "staple", 2)]
    [InlineData("湯麵線", "fridge", "staple", 2)]
    [InlineData("雞肉冬粉", "fridge", "staple", 2)]
    [InlineData("Cooked pasta", "fridge", "staple", 2)]
    [InlineData("Leftover rice", "fridge", "staple", 2)]
    [InlineData("Chicken rice", "fridge", "staple", 2)]
    [InlineData("冷凍炒米粉", "freezer", "staple", 90)]
    // Dry goods named with a pantry food, an overlapping keyword or an instant-noodle flavour stay dry goods.
    [InlineData("綠豆冬粉", "pantry", "staple", 365)]
    [InlineData("玉米粉", "pantry", "staple", 365)]
    [InlineData("在來米粉", "pantry", "staple", 365)]
    [InlineData("牛肉泡麵", "pantry", "staple", 180)]
    [InlineData("壽司米", "pantry", "staple", 180)]
    [InlineData("Sushi rice", "pantry", "staple", 180)]
    [InlineData("Instant noodles", "pantry", "staple", 180)]
    [InlineData("Egg noodles", "fridge", "staple", 2)]
    public void FreshAndCookedStarchesAreNotDryGoods(string name, string location, string category, int days)
    {
        var preset = InventoryPresets.Match(name);

        Assert.NotNull(preset);
        Assert.Equal((location, category, days), (preset.Location, preset.Category, preset.Days));
    }

    [Theory]
    // Cooked rice keeps a few days in the fridge, never the dry rice's months in the pantry.
    [InlineData("白飯", "fridge", "staple", 3)]
    [InlineData("白米飯", "fridge", "staple", 3)]
    [InlineData("炒飯", "fridge", "staple", 3)]
    [InlineData("蝦仁炒飯", "fridge", "staple", 3)]
    [InlineData("滷肉飯", "fridge", "staple", 3)]
    [InlineData("蛋包飯", "fridge", "staple", 3)]
    [InlineData("油飯", "fridge", "staple", 3)]
    [InlineData("肉粽", "fridge", "staple", 3)]
    [InlineData("稀飯", "fridge", "staple", 3)]
    [InlineData("皮蛋瘦肉粥", "fridge", "staple", 2)]
    [InlineData("飯糰", "fridge", "staple", 1)]
    [InlineData("鮭魚壽司", "fridge", "staple", 1)]
    [InlineData("雞腿便當", "fridge", "staple", 1)]
    [InlineData("Fried rice", "fridge", "staple", 3)]
    [InlineData("Chicken fried rice", "fridge", "staple", 3)]
    [InlineData("Cooked rice", "fridge", "staple", 3)]
    [InlineData("Steamed rice", "fridge", "staple", 3)]
    [InlineData("Mushroom risotto", "fridge", "staple", 3)]
    [InlineData("Rice congee", "fridge", "staple", 2)]
    [InlineData("Rice balls", "fridge", "staple", 1)]
    [InlineData("Onigiri", "fridge", "staple", 1)]
    [InlineData("冷凍炒飯", "freezer", "staple", 90)]
    [InlineData("Brown rice", "pantry", "staple", 180)]
    [InlineData("池上米", "pantry", "staple", 180)]
    public void CookedRiceIsNotDryRice(string name, string location, string category, int days)
    {
        var preset = InventoryPresets.Match(name);

        Assert.NotNull(preset);
        Assert.Equal((location, category, days), (preset.Location, preset.Category, preset.Days));
    }

    [Theory]
    // Negated frozen labels are not freezer instructions.
    [InlineData("雞胸肉（非冷凍）", "fridge", "protein", 2)]
    [InlineData("鮮奶（不可冷凍）", "fridge", "dairy", 7)]
    [InlineData("鮮奶 勿冷凍", "fridge", "dairy", 7)]
    [InlineData("豆腐（不能冷凍）", "fridge", "protein", 3)]
    [InlineData("優格不宜冷凍", "fridge", "dairy", 14)]
    [InlineData("草莓（避免冷凍）", "fridge", "fruit", 3)]
    [InlineData("鮮奶請勿冷凍", "fridge", "dairy", 7)]
    [InlineData("雞腿不冷凍", "fridge", "protein", 2)]
    [InlineData("雞腿（無需冷凍）", "fridge", "protein", 2)]
    [InlineData("鮭魚未冷凍", "fridge", "protein", 2)]
    // A positive 冷凍 elsewhere in the name still counts.
    [InlineData("雞腿（非冷凍）冷凍", "freezer", "protein", 90)]
    [InlineData("可冷凍鮮奶", "freezer", "dairy", 90)]
    public void NegatedFrozenLabelsKeepTheFoodsOwnStorage(string name, string location, string category, int days)
    {
        var preset = InventoryPresets.Match(name);

        Assert.NotNull(preset);
        Assert.Equal((location, category, days), (preset.Location, preset.Category, preset.Days));
    }

    [Theory]
    [InlineData("非冷凍")]
    [InlineData("不可冷凍")]
    [InlineData("（請勿冷凍）")]
    public void NegatedFrozenLabelsAloneMatchNoPreset(string name) => Assert.Null(InventoryPresets.Match(name));

    [Theory]
    [InlineData("冷凍", true)]
    [InlineData("冷凍冷凍", true)]
    [InlineData("非冷凍", false)]
    [InlineData("不要冷凍", false)]
    [InlineData("禁止冷凍", false)]
    [InlineData("非冷凍冷凍", true)]
    [InlineData("可冷凍", true)]
    [InlineData("冷藏", false)]
    [InlineData("", false)]
    public void SaysFrozenIgnoresNegatedLabels(string name, bool frozen) =>
        Assert.Equal(frozen, InventoryPresets.SaysFrozen(name));

    [Theory]
    // Perishable dishes and desserts are not the long-lived salt, sugar, oil, pepper, tea, beans or potatoes in them.
    [InlineData("鹽酥雞", "fridge", "protein", 2)]
    [InlineData("鹽水雞", "fridge", "protein", 2)]
    [InlineData("麻油雞", "fridge", "protein", 2)]
    [InlineData("薑母鴨", "fridge", "protein", 2)]
    [InlineData("醬鴨", "fridge", "protein", 2)]
    [InlineData("糖醋肉", "fridge", "protein", 2)]
    [InlineData("油封肉", "fridge", "protein", 2)]
    [InlineData("黑糖糕", "fridge", "other", 3)]
    [InlineData("綠豆糕", "fridge", "other", 3)]
    [InlineData("蘿蔔糕", "fridge", "other", 3)]
    [InlineData("碗粿", "fridge", "other", 3)]
    [InlineData("Coffee cake", "fridge", "other", 3)]
    [InlineData("Rice cakes", "fridge", "other", 3)]
    [InlineData("胡椒餅", "fridge", "staple", 2)]
    [InlineData("紅豆餅", "fridge", "staple", 2)]
    [InlineData("茶凍", "fridge", "other", 3)]
    [InlineData("咖啡凍", "fridge", "other", 3)]
    [InlineData("仙草凍", "fridge", "other", 3)]
    [InlineData("豆花", "fridge", "other", 3)]
    [InlineData("馬鈴薯泥", "fridge", "other", 3)]
    [InlineData("豆沙包", "fridge", "other", 3)]
    [InlineData("蜜紅豆", "fridge", "other", 3)]
    [InlineData("紅豆湯", "fridge", "other", 2)]
    [InlineData("Tomato soup", "fridge", "other", 2)]
    [InlineData("糯米腸", "fridge", "other", 3)]
    [InlineData("肉桂捲", "fridge", "other", 3)]
    [InlineData("油桃", "fridge", "fruit", 5)]
    [InlineData("牛油果", "pantry", "fruit", 5)]
    [InlineData("Sugar snap peas", "fridge", "vegetable", 5)]
    [InlineData("沙拉醬", "fridge", "seasoning", 180)]
    // Shelf-stable products named after those foods stay shelf-stable.
    [InlineData("肉桂粉", "pantry", "seasoning", 365)]
    [InlineData("雞粉", "pantry", "seasoning", 365)]
    [InlineData("雞精", "pantry", "other", 365)]
    [InlineData("肉鬆", "pantry", "other", 60)]
    [InlineData("仙草茶", "pantry", "other", 180)]
    [InlineData("太白粉", "pantry", "staple", 365)]
    public void PerishableDishesAreNotTheirLongLivedSeasoning(string name, string location, string category, int days)
    {
        var preset = InventoryPresets.Match(name);

        Assert.NotNull(preset);
        Assert.Equal((location, category, days), (preset.Location, preset.Category, preset.Days));
    }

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
