using System.Text.Json;
using Xunit;

namespace FreshDays.Tests;

public class RecipeRecommenderTests
{
    private static readonly DateOnly Today = new(2026, 12, 30);
    private static readonly RecipeRecommender Recommender = RecipeRecommender.Default;

    [Fact]
    public void ExpiringMeansTodayToThreeDaysLaterAndExpiredItemsAreIgnored()
    {
        // Today and today + 3 are expiring: recipes with the chicken, nothing missing first, then catalog order.
        foreach (var date in new[] { "2026-12-30", "2027-01-02" })
        {
            var result = Recommend([Item("c", "雞胸肉", date)]);
            Assert.Equal("expiring", result.Mode);
            Assert.Equal(["soy-braised-chicken", "basil-chicken", "mushroom-chicken-soup"], Ids(result));
            Assert.Equal([0, 1, 1], result.Recipes.Select(recipe => recipe.Missing.Length));
        }

        // Today + 4 is ordinary stock: only the recipe with nothing missing, as pantry.
        var later = Recommend([Item("c", "雞胸肉", "2027-01-03")]);
        Assert.Equal("pantry", later.Mode);
        Assert.Equal(["soy-braised-chicken"], Ids(later));

        // Yesterday is expired: it is not stock and not an expiring item either.
        var expired = Recommend([Item("c", "雞胸肉", "2026-12-29")]);
        Assert.Equal(("none", "2026-12-30"), (expired.Mode, expired.Date));
        Assert.Empty(expired.Recipes);
    }

    [Fact]
    public void ExpiringRecipesMissAtMostTwoMainIngredientsAndAreNotToppedUpFromOtherModes()
    {
        // Potato stew needs pork, potato, carrot and onion: with only the potato three are missing.
        Assert.Equal("none", Recommend([Item("p", "馬鈴薯", "2026-12-31")]).Mode);

        // With a carrot two are missing. The cabbage could be cooked with nothing missing but uses no expiring item.
        var result = Recommend([Item("p", "馬鈴薯", "2026-12-31"), Item("r", "紅蘿蔔"), Item("k", "高麗菜")]);
        Assert.Equal("expiring", result.Mode);
        var stew = Assert.Single(result.Recipes);
        Assert.Equal("potato-pork-stew", stew.Id);
        Assert.Equal([new RecipeUse("p", "馬鈴薯", "2026-12-31"), new RecipeUse("r", "紅蘿蔔", null)], stew.Uses);
        Assert.Equal([("pork_cuts", "梅花肉片"), ("onion", "洋蔥")], stew.Missing.Select(missing => (missing.Key, missing.Name)));
    }

    [Fact]
    public void NothingMissingComesFirstThenTheEarliestExpiryThenMoreExpiringItemsAndMainIngredientsAreSpread()
    {
        // 0 missing: greens egg soup (eggs today, greens) and steamed egg (eggs today), greens tofu soup (greens and tofu,
        // two expiring), garlic greens and blanched greens (greens), braised tofu (tofu). Greens egg soup and steamed egg
        // share eggs as their first use, so steamed egg waits; garlic and blanched greens share the greens.
        var result = Recommend([Item("g", "青江菜", "2026-12-31"), Item("e", "雞蛋", "2026-12-30"), Item("t", "板豆腐", "2027-01-02")]);

        Assert.Equal("expiring", result.Mode);
        Assert.Equal(["greens-egg-soup", "greens-tofu-soup", "braised-tofu"], Ids(result));
        Assert.All(result.Recipes, recipe => Assert.Empty(recipe.Missing));
        Assert.Equal(["e", "g"], result.Recipes[0].Uses.Select(use => use.InventoryId));
    }

    [Fact]
    public void RecipesWithNothingMissingBeatEarlierExpiringOnesAndRepeatedMainIngredientsFillTheRest()
    {
        // The tomatoes expire first but every tomato recipe misses an egg or tofu; the greens can be cooked as they are.
        var result = Recommend([Item("m", "小番茄", "2026-12-30"), Item("g", "青江菜", "2027-01-01")]);

        Assert.Equal(["garlic-greens", "blanched-greens", "tomato-egg"], Ids(result));
        Assert.Equal([0, 0, 1], result.Recipes.Select(recipe => recipe.Missing.Length));
        Assert.Equivalent(new RecipeMissing("egg", "雞蛋", []), Assert.Single(result.Recipes[2].Missing), strict: true);
    }

    [Fact]
    public void MainIngredientsAreSpreadOnlyWithinTheSameMissingGroupSoNothingMissingStaysFirst()
    {
        // The eggs expire first; the tomatoes later. Tomato egg (two expiring), greens egg soup and steamed egg miss nothing
        // and all use the eggs first; tomato tofu soup uses the tomatoes first but misses tofu. Spreading main ingredients
        // across missing groups would put it second and leave steamed egg out.
        var result = Recommend([Item("e", "雞蛋", "2026-12-30"), Item("m", "牛番茄", "2027-01-02"), Item("g", "青江菜")]);

        Assert.Equal("expiring", result.Mode);
        Assert.Equal(["tomato-egg", "greens-egg-soup", "steamed-egg"], Ids(result));
        Assert.All(result.Recipes, recipe => Assert.Empty(recipe.Missing));
    }

    [Fact]
    public void FallbackUsesOtherStockWhenExpiringItemsMakeNoRecipe()
    {
        // Unmatched, excluded and unusable expiring items all count as expiring.
        foreach (var expiring in new[] { "衛生紙", "鮮奶", "馬鈴薯" })
        {
            var result = Recommend([Item("x", expiring, "2026-12-31"), Item("e", "雞蛋")]);
            Assert.Equal("fallback", result.Mode);
            var recipe = Assert.Single(result.Recipes);
            Assert.Equal(("steamed-egg", "電鍋蒸蛋"), (recipe.Id, recipe.Title));
            Assert.Equal([new RecipeUse("e", "雞蛋", null)], recipe.Uses);
            Assert.Empty(recipe.Missing);
            Assert.Equal(["鹽"], recipe.Seasonings);
            Assert.Equal(3, recipe.Steps.Length);
        }
        Assert.Equal("none", Recommend([Item("x", "衛生紙", "2026-12-31")]).Mode);
        Assert.Equal("none", Recommend([]).Mode);
        Assert.Equal("none", Recommend([Item("x", "衛生紙")]).Mode);
    }

    [Fact]
    public void PantryAndFallbackRotateDailyAndStayFixedWithinADay()
    {
        StockItem[] stock = [Item("g", "青江菜"), Item("e", "雞蛋"), Item("t", "板豆腐"), Item("m", "牛番茄")];
        // The recipes these four items cook with nothing missing, in catalog order.
        var complete = EmbeddedRecipeData.Read<RecipeData>("recipes.json").Recipes
            .Where(recipe => new RecipeRecommender(IngredientMatcher.Default, [recipe]).Recommend(stock, [], Today).Recommendations.Recipes.Count == 1)
            .Select(recipe => recipe.Id).ToArray();
        Assert.Equal(["garlic-greens", "blanched-greens", "greens-tofu-soup", "greens-egg-soup", "tomato-egg", "steamed-egg",
            "braised-tofu", "tomato-tofu-soup"], complete);

        var days = Enumerable.Range(0, complete.Length).Select(day =>
            Recommender.Recommend(stock, [], Today.AddDays(day)).Recommendations).ToArray();
        Assert.All(days, day => Assert.Equal(("pantry", 3), (day.Mode, day.Recipes.Count)));
        // Each day starts one recipe later in the catalog, so every recipe leads once.
        var first = Array.IndexOf(complete, days[0].Recipes[0].Id);
        Assert.Equal(complete.Select((_, day) => complete[(first + day) % complete.Length]), days.Select(day => day.Recipes[0].Id));
        Assert.Equal(JsonSerializer.Serialize(days[0]), JsonSerializer.Serialize(Recommender.Recommend(stock, [], Today).Recommendations));

        var fallback = Recommender.Recommend([.. stock, Item("x", "衛生紙", "2026-12-31")], [], Today).Recommendations;
        Assert.Equal("fallback", fallback.Mode);
        Assert.Equal(Ids(days[0]), Ids(fallback));
    }

    [Fact]
    public void OneItemFillsOneMainIngredientAndSingleIngredientsAreFilledBeforeCategories()
    {
        var recipe = new Recipe("egg-pair", "雙蛋", "蛋", [new RecipeIngredient(null, "eggs", "1 顆"), new RecipeIngredient("egg", null, "1 顆")],
            ["鹽"], ["打蛋。", "煎蛋。", "起鍋。"]);
        var recommender = new RecipeRecommender(IngredientMatcher.Default, [recipe]);

        var single = recommender.Recommend([Item("e", "雞蛋", "2026-12-31")], [Shopping("s", "土雞蛋")], Today).Recommendations;
        var only = Assert.Single(single.Recipes);
        Assert.Equal(["e"], only.Uses.Select(use => use.InventoryId));
        Assert.Equivalent(new RecipeMissing("eggs", "雞蛋", ["s"]), Assert.Single(only.Missing), strict: true);

        var both = recommender.Recommend([Item("b", "雞蛋"), Item("a", "雞蛋", "2026-12-31")], [], Today).Recommendations;
        Assert.Equal(["a", "b"], Assert.Single(both.Recipes).Uses.Select(use => use.InventoryId));
        Assert.Empty(both.Recipes[0].Missing);
    }

    [Fact]
    public void EachMainIngredientTakesTheEarliestExpiringItemThenTheLowestId()
    {
        var result = Recommend([Item("z-none", "雞蛋"), Item("y-late", "雞蛋", "2027-01-20"), Item("b-soon", "雞蛋", "2027-01-01"),
            Item("a-soon", "雞蛋", "2027-01-01"), Item("old", "雞蛋", "2026-12-01")]);

        Assert.All(result.Recipes, recipe => Assert.Equal("a-soon", recipe.Uses[0].InventoryId));
        Assert.Equal(new RecipeUse("a-soon", "雞蛋", "2027-01-01"), result.Recipes.Single(recipe => recipe.Id == "steamed-egg").Uses.Single());

        var undated = Recommend([Item("b", "雞蛋"), Item("a", "雞蛋")]);
        Assert.Equal("a", undated.Recipes.Single().Uses.Single().InventoryId);
    }

    [Fact]
    public void ShoppingIdsListEveryShoppingItemThatFillsTheMissingIngredientWhetherBoughtOrNot()
    {
        ShoppingItem[] shopping = [Shopping("lettuce", "A菜"), Shopping("other-lettuce", "大陸妹 1把"), Shopping("pudding", "雞蛋布丁"),
            Shopping("egg", "雞蛋 10入"), Shopping("slices", "牛肉片"), Shopping("shank", "牛腱"), Shopping("paper", "衛生紙")];

        var eggs = Recommender.Recommend([Item("t", "牛番茄", "2026-12-31"), Item("o", "豆腐")], shopping, Today).Recommendations;
        var tomatoEgg = eggs.Recipes.Single(recipe => recipe.Id == "tomato-egg");
        Assert.Equivalent(new RecipeMissing("egg", "雞蛋", ["egg"]), Assert.Single(tomatoEgg.Missing), strict: true);

        var greens = Recommender.Recommend([Item("p", "梅花肉片", "2026-12-31")], shopping, Today).Recommendations;
        var greensPork = greens.Recipes.Single(recipe => recipe.Id == "greens-pork");
        Assert.Equivalent(new RecipeMissing("leafy_greens", "青江菜", ["lettuce", "other-lettuce"]), Assert.Single(greensPork.Missing), strict: true);

        var stew = new RecipeRecommender(IngredientMatcher.Default, [.. EmbeddedRecipeData.Read<RecipeData>("recipes.json").Recipes
            .Where(recipe => recipe.Id is "carrot-beef-stew" or "scallion-beef")]);
        var beef = stew.Recommend([Item("c", "紅蘿蔔", "2026-12-31"), Item("s", "青蔥", "2026-12-31")], shopping, Today).Recommendations;
        Assert.Equivalent(new[] { new RecipeMissing("beef_stew", "牛腩", ["shank"]) }, beef.Recipes.Single(recipe => recipe.Id == "carrot-beef-stew").Missing, strict: true);
        Assert.Equivalent(new[] { new RecipeMissing("beef_cuts", "牛肉片", ["slices", "shank"]) }, beef.Recipes.Single(recipe => recipe.Id == "scallion-beef").Missing, strict: true);
    }

    [Fact]
    public void CountsSplitMatchedExcludedAndUnmatchedItems()
    {
        var (recommendations, counts) = Recommender.Recommend([Item("a", "雞蛋"), Item("b", "鮮奶"), Item("c", "衛生紙"),
            Item("d", "高麗菜", "2026-01-01")], [], Today);

        Assert.Equal(new RecommendationCounts(4, 2, 1, 1), counts);
        Assert.Equal("pantry", recommendations.Mode);
    }

    private static RecipeRecommendations Recommend(StockItem[] stock) => Recommender.Recommend(stock, [], Today).Recommendations;

    private static string[] Ids(RecipeRecommendations recommendations) => [.. recommendations.Recipes.Select(recipe => recipe.Id)];

    private static StockItem Item(string id, string name, string? expiresAt = null) =>
        new(id, name, expiresAt is null ? null : DateOnly.ParseExact(expiresAt, "yyyy-MM-dd"));

    private static ShoppingItem Shopping(string id, string name) => new(id, name);
}
