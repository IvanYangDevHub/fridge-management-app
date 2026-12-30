using System.Text.Json;
using Xunit;

namespace FreshDays.Tests;

public class IngredientMatcherTests
{
    private static readonly IngredientMatcher Matcher = IngredientMatcher.Default;

    /// <summary>
    /// The trial samples (main, holdout, stress and both review counterexample sets), the README examples, every
    /// dictionary word and some port edge cases give exactly the verdicts of the reviewed Python reference matcher.
    /// </summary>
    [Fact]
    public void EveryTrialSampleMatchesLikeTheReferenceMatcher()
    {
        using var golden = JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "RecipeData", "matcher-golden.json")));
        var results = golden.RootElement.GetProperty("results").EnumerateArray().ToArray();
        Assert.True(results.Length > 800);
        Assert.Equal(310, results.Count(result => result.GetProperty("set").GetString()!.StartsWith("samples-", StringComparison.Ordinal)));
        var differences = results.Select(result =>
        {
            var name = result.GetProperty("name").GetString()!;
            var expected = (result.GetProperty("status").GetString(), result.GetProperty("key").GetString(), result.GetProperty("reason").GetString());
            var match = Matcher.Match(name);
            var actual = (match.Outcome.ToString().ToLowerInvariant(), match.Key, match.Reason);
            return expected == actual ? null : $"{name}: expected {expected}, got {actual}";
        }).OfType<string>().ToArray();
        Assert.Empty(differences);
    }

    [Theory]
    [InlineData("A菜", "lettuce")]
    [InlineData("大陸妹 1把", "lettuce")]
    [InlineData("臺灣鯛魚片", "tilapia")]
    [InlineData("【產銷履歷】青江菜 約300g", "bok_choy")]
    [InlineData("雞蛋豆腐", "egg_tofu")]
    [InlineData("雞里肌肉", "chicken_breast")]
    [InlineData("牛五花肉片", "beef_slices")]
    [InlineData("鯖魚(薄鹽)", "mackerel")]
    [InlineData("排骨(湯用)", "pork_ribs")]
    [InlineData("豆乾", "dried_tofu")]
    [InlineData("無抗生素排骨", "pork_ribs")]
    [InlineData("黑豬絞肉", "pork_mince")]
    [InlineData("雞肉絞肉", "chicken_mince")]
    [InlineData("沙拉用小黃瓜", "cucumber")]
    [InlineData("(火鍋)牛肉片", "beef_slices")]
    [InlineData("素食高麗菜", "cabbage")]
    public void AliasesPackagingAndUsageNotesMatchTheIngredient(string name, string key) =>
        Assert.Equal(new IngredientMatch(MatchOutcome.Matched, key, Matcher.Ingredients[key].Category), Matcher.Match(name));

    [Theory]
    [InlineData("蛋 10入", "egg")]
    [InlineData("蛋(10顆)", "egg")]
    [InlineData("蛋 x10", "egg")]
    [InlineData("蛋 x10顆", "egg")]
    [InlineData("蛋×10顆", "egg")]
    [InlineData("蛋*10入", "egg")]
    [InlineData("蔥 ×2把", "scallion")]
    [InlineData("蛋-10入", "egg")]
    [InlineData("有機蔥", "scallion")]
    [InlineData("蔥(三星蔥)", "scallion")]
    [InlineData("蝦 1盒", "shrimp")]
    [InlineData("蛋(雞蛋豆腐)", "egg_tofu")]
    public void SingleCharacterAliasesOnlyCountAsTheWholeName(string name, string key) =>
        Assert.Equal(key, Matcher.Match(name).Key);

    [Theory]
    [InlineData("皮蛋")]
    [InlineData("茶葉蛋")]
    [InlineData("蛋(茶葉蛋)")]
    [InlineData("蒜苗")]
    [InlineData("龍蝦")]
    public void SingleCharactersInsideOtherWordsDoNotMatch(string name) =>
        Assert.NotEqual(MatchOutcome.Matched, Matcher.Match(name).Outcome);

    [Theory]
    [InlineData("高麗菜水餃", "prepared")]
    [InlineData("昨天剩的高麗菜", "prepared")]
    [InlineData("烤雞腿", "prepared")]
    [InlineData("雞腿便當", "prepared")]
    [InlineData("雞胸肉（開封即可食用）", "prepared")]
    [InlineData("排骨 (湯)", "prepared")]
    [InlineData("牛肉火鍋", "prepared")]
    [InlineData("番茄炒蛋", "prepared")]
    [InlineData("果汁：番茄", "drink")]
    [InlineData("商品(果汁【番茄】)", "drink")]
    [InlineData("雞蛋豆漿", "drink")]
    [InlineData("鮮奶", "drink")]
    [InlineData("杏仁豆腐", "snack")]
    [InlineData("雞蛋布丁", "snack")]
    [InlineData("餅乾-雞蛋", "snack")]
    [InlineData("雞肉香腸", "processed")]
    [InlineData("素雞", "processed")]
    [InlineData("雞肉絞肉（素）", "processed")]
    [InlineData("植物牛肉", "processed")]
    [InlineData("沙拉油", "seasoning")]
    [InlineData("鹹蛋", "not_stocked")]
    public void PreparedFoodDrinksSnacksAndProcessedFoodAreExcluded(string name, string reason) =>
        Assert.Equal(IngredientMatch.Excluded(reason), Matcher.Match(name));

    [Theory]
    [InlineData("羊肉絞肉")]
    [InlineData("羊子排")]
    [InlineData("鴨二節翅")]
    [InlineData("絞肉(雞)")]
    [InlineData("魚肉末")]
    [InlineData("鮮蝦蛤蜊")]
    [InlineData("鴨蛋")]
    [InlineData("衛生紙")]
    [InlineData("")]
    public void AnotherAnimalOrAnUnknownNameIsSkipped(string name) =>
        Assert.Same(IngredientMatch.Unmatched, Matcher.Match(name));

    /// <summary>
    /// Only the generic 牛肉 counts as a stewing cut. When the name says how it is cut or that it is not for stewing
    /// (片, 薄片, 火鍋, 涮, 絲, 絞), written together, with spaces or in brackets, and even when that word is blanked
    /// (火鍋片, 火鍋用), it goes to the matching cut instead.
    /// </summary>
    [Theory]
    [InlineData("牛肉薄片", "beef_slices")]
    [InlineData("牛肉（火鍋用薄片）", "beef_slices")]
    [InlineData("牛肉 薄片", "beef_slices")]
    [InlineData("牛肉(薄片)", "beef_slices")]
    [InlineData("冷凍牛肉薄片 300g", "beef_slices")]
    [InlineData("牛肉火鍋片", "beef_slices")]
    [InlineData("牛肉（火鍋片）", "beef_slices")]
    [InlineData("牛肉 火鍋片", "beef_slices")]
    [InlineData("【冷凍】牛肉 / 火鍋片", "beef_slices")]
    [InlineData("火鍋用牛肉", "beef_slices")]
    [InlineData("牛肉(火鍋用)", "beef_slices")]
    [InlineData("牛肉(火鍋)", "beef_slices")]
    [InlineData("涮涮鍋牛肉", "beef_slices")]
    [InlineData("牛肉 (涮)", "beef_slices")]
    [InlineData("牛肉切絲", "beef_stir_fry")]
    [InlineData("牛肉(絲)", "beef_stir_fry")]
    [InlineData("牛肉(絞)", "beef_mince")]
    [InlineData("牛肉 絞碎", "beef_mince")]
    [InlineData("牛肉", "beef_stew")]
    [InlineData("冷凍牛肉", "beef_stew")]
    [InlineData("牛肉 300g", "beef_stew")]
    [InlineData("產銷履歷 牛肉", "beef_stew")]
    [InlineData("【產銷履歷】牛肉 約300g", "beef_stew")]
    [InlineData("牛肉 (紅燒用)", "beef_stew")]
    [InlineData("牛肉塊", "beef_stew")]
    [InlineData("牛腩", "beef_stew")]
    [InlineData("牛肉片", "beef_slices")]
    [InlineData("牛五花", "beef_slices")]
    [InlineData("牛肉絲", "beef_stir_fry")]
    [InlineData("牛絞肉", "beef_mince")]
    [InlineData("豬梅花肉片", "pork_shoulder")]
    [InlineData("豬肉火鍋片", "pork")]
    [InlineData("梅花豬火鍋片", "pork_shoulder")]
    public void OnlyPlainBeefCountsAsAStewingCut(string name, string key) =>
        Assert.Equal(new IngredientMatch(MatchOutcome.Matched, key, Matcher.Ingredients[key].Category), Matcher.Match(name));

    /// <summary>
    /// A beef cut written out in the name wins over a generic 牛肉 that ends later, such as an origin note in brackets
    /// (牛五花（澳洲牛肉）), whichever cut it is, including the aliases that themselves start with 牛肉.
    /// </summary>
    [Theory]
    [InlineData("牛五花（澳洲牛肉）", "beef_slices")]
    [InlineData("牛五花(牛肉)", "beef_slices")]
    [InlineData("牛五花肉（美國牛肉）", "beef_slices")]
    [InlineData("牛三層肉（澳洲牛肉）", "beef_slices")]
    [InlineData("牛肉片（澳洲牛肉）", "beef_slices")]
    [InlineData("牛排（美國牛肉）", "beef_steak")]
    [InlineData("牛小排（美國牛肉）", "beef_steak")]
    [InlineData("牛肋排（澳洲牛肉）", "beef_steak")]
    [InlineData("牛排骨（牛肉）", "beef_steak")]
    [InlineData("牛腩（澳洲牛肉）", "beef_stew")]
    [InlineData("牛腱（紐西蘭牛肉）", "beef_stew")]
    [InlineData("牛肋條（美國牛肉）", "beef_stew")]
    [InlineData("牛肉塊（澳洲牛肉）", "beef_stew")]
    [InlineData("牛肉絲（澳洲牛肉）", "beef_stir_fry")]
    [InlineData("牛里肌（美國牛肉）", "beef_stir_fry")]
    [InlineData("牛里肌肉（澳洲牛肉）", "beef_stir_fry")]
    [InlineData("牛梅花（美國牛肉）", "beef_stir_fry")]
    [InlineData("牛梅花肉（牛肉）", "beef_stir_fry")]
    [InlineData("和牛（澳洲牛肉）", "beef_stir_fry")]
    [InlineData("牛絞肉（美國牛肉）", "beef_mince")]
    [InlineData("牛絞（牛肉）", "beef_mince")]
    [InlineData("牛肉末（美國牛肉）", "beef_mince")]
    [InlineData("牛肉絞肉（澳洲牛肉）", "beef_mince")]
    [InlineData("牛五花 澳洲牛肉", "beef_slices")]
    [InlineData("牛小排-美國牛肉 300g", "beef_steak")]
    public void ANamedBeefCutWinsOverATrailingGenericBeef(string name, string key) =>
        Assert.Equal(new IngredientMatch(MatchOutcome.Matched, key, Matcher.Ingredients[key].Category), Matcher.Match(name));

    [Theory]
    [InlineData("滷牛肉薄片")]
    [InlineData("滷牛肉火鍋片")]
    [InlineData("滷牛肉（火鍋片）")]
    [InlineData("炒牛肉絲")]
    [InlineData("滷牛腱（澳洲牛肉）")]
    public void PreparedBeefIsStillExcludedWhateverTheCut(string name) =>
        Assert.Equal(IngredientMatch.Excluded("prepared"), Matcher.Match(name));

    [Theory]
    [InlineData("菜a", "edge")]
    [InlineData("菜a1", "edge")]
    [InlineData("菜a1菜ab", "edge")]
    [InlineData("1a菜", "front")]
    [InlineData("a菜", "front")]
    [InlineData("菜ab", null)]
    [InlineData("ba菜", null)]
    public void WordsStartingOrEndingWithAnAsciiLetterNeedAWordBoundary(string name, string? key)
    {
        var matcher = new IngredientMatcher(new IngredientData(
            new IngredientNormalization([], [], new UsageNotes([], []), [], new WholeNameRules([], [], [])),
            [new IngredientCategory("greens", "葉菜", "edge")],
            [new IngredientEntry("edge", "菜a", "greens", null, ["菜a"], null), new IngredientEntry("front", "a菜", "greens", null, ["a菜"], null)],
            new SpeciesGuard([], []), [], []));

        Assert.Equal(key, matcher.Match(name).Key);
    }
}
