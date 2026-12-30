using System.Text.RegularExpressions;
using Xunit;

namespace FreshDays.Tests;

/// <summary>Integrity of the embedded recipes and ingredient dictionary, including the three approved adjustments.</summary>
public class RecipeDataTests
{
    private static readonly RecipeData Data = EmbeddedRecipeData.Read<RecipeData>("recipes.json");
    private static readonly IngredientData Dictionary = EmbeddedRecipeData.Read<IngredientData>("ingredients.json");
    private static readonly IngredientMatcher Matcher = IngredientMatcher.Default;
    private static readonly string[] RawAnimalCategories = ["pork_cuts", "minced_meats", "ribs", "chicken_cuts", "beef_cuts", "fish", "shellfish"];
    private static readonly Dictionary<string, string> Aromatics = new() { ["scallion"] = "青蔥", ["ginger"] = "薑", ["garlic"] = "蒜頭" };

    [Fact]
    public void ThereAre38RecipesWithTheApprovedIdsAndUniqueTitles()
    {
        Assert.Equal([
            "garlic-greens", "blanched-greens", "greens-pork", "greens-tofu-soup", "greens-egg-soup", "spinach-egg",
            "hand-torn-cabbage", "napa-braise", "tomato-egg", "scallion-omelet", "radish-omelet", "steamed-egg", "chive-egg",
            "mushroom-tofu", "braised-tofu", "tofu-mince-steam", "tomato-tofu-soup", "dried-tofu-pork", "pepper-pork",
            "cabbage-pork", "ginger-pork", "minced-pork-sauce", "corn-rib-soup", "potato-pork-stew", "green-beans-mince",
            "soy-braised-chicken", "basil-chicken", "mushroom-chicken-soup", "scallion-beef", "carrot-beef-stew",
            "pan-fried-fish", "steamed-fish", "shrimp-egg", "luffa-clam", "garlic-mushrooms", "basil-eggplant",
            "garlic-florets", "garlic-cucumber",
        ], Data.Recipes.Select(recipe => recipe.Id));
        Assert.All(Data.Recipes, recipe => Assert.Matches("^[a-z0-9]+(-[a-z0-9]+)*$", recipe.Id));
        Assert.Equal(Data.Recipes.Length, Data.Recipes.Select(recipe => recipe.Title).Distinct().Count());
        Assert.All(Data.Recipes, recipe => Assert.Contains(recipe.Group, new[] { "葉菜", "蛋", "豆腐", "豬肉", "雞肉", "牛肉", "海鮮", "蔬菜" }));
    }

    [Fact]
    public void EveryRecipeHasThreeOrFourDistinctStepsAndKnownIngredientsAndSeasonings()
    {
        foreach (var recipe in Data.Recipes)
        {
            Assert.InRange(recipe.Steps.Length, 3, 4);
            Assert.All(recipe.Steps, step => Assert.False(string.IsNullOrWhiteSpace(step)));
            Assert.Equal(recipe.Steps.Length, recipe.Steps.Distinct().Count());
            Assert.InRange(recipe.Ingredients.Length, 1, 4);
            Assert.All(recipe.Ingredients, slot =>
            {
                Assert.True(slot.Ingredient is null != (slot.Category is null), $"{recipe.Id} {slot}");
                Assert.True(slot.IsCategory ? Matcher.Categories.ContainsKey(slot.Key) : Matcher.Ingredients.ContainsKey(slot.Key),
                    $"{recipe.Id} {slot.Key}");
                Assert.False(string.IsNullOrWhiteSpace(slot.Amount));
            });
            Assert.Equal(recipe.Ingredients.Length, recipe.Ingredients.Select(slot => slot.Key).Distinct().Count());
            // One item could fill an ingredient and its own category, so a recipe never asks for both.
            var categories = recipe.Ingredients.Where(slot => slot.IsCategory).Select(slot => slot.Key).ToHashSet();
            Assert.DoesNotContain(recipe.Ingredients, slot => !slot.IsCategory && categories.Contains(Matcher.Ingredients[slot.Key].Category));
            Assert.Subset(Data.PantrySeasonings.ToHashSet(), recipe.Seasonings.ToHashSet());
            Assert.Equal(recipe.Seasonings.Length, recipe.Seasonings.Distinct().Count());
        }
        Assert.All(Data.PantrySeasonings, seasoning => Assert.Contains(Data.Recipes, recipe => recipe.Seasonings.Contains(seasoning)));
    }

    [Fact]
    public void TheDictionaryIsConsistent()
    {
        var keys = Dictionary.Ingredients.Select(ingredient => ingredient.Key).ToArray();
        var categories = Dictionary.Categories.Select(category => category.Key).ToArray();
        Assert.Equal(keys.Length, keys.Distinct().Count());
        Assert.Equal(categories.Length, categories.Distinct().Count());
        Assert.Empty(keys.Intersect(categories));
        Assert.All(Dictionary.Ingredients, ingredient => Assert.Contains(ingredient.Category, categories));
        Assert.All(Dictionary.Ingredients, ingredient =>
            Assert.Equal(RawAnimalCategories.Contains(ingredient.Category), ingredient.Species is not null));
        Assert.All(Dictionary.Ingredients.SelectMany(ingredient => ingredient.Aliases), alias => Assert.True(alias.Length >= 2, alias));
        Assert.All(Dictionary.Ingredients.SelectMany(ingredient => ingredient.WholeNameAliases ?? []), alias => Assert.Single(alias));
        // A generic alias belongs to one ingredient, and its cuts are existing ingredients of the same animal.
        Assert.All(Dictionary.GenericAliases ?? [], generic =>
        {
            var own = Assert.Single(Dictionary.Ingredients, ingredient => ingredient.Aliases.Contains(generic.Alias));
            Assert.All(generic.Cuts, cut => Assert.Equal(own.Species, Matcher.Ingredients[cut.Ingredient].Species));
        });
        foreach (var category in Dictionary.Categories)
        {
            Assert.Equal(category.Key, Matcher.Ingredients[category.DefaultIngredient].Category);
            // The default shopping name matches back to the category, so buying it fills the recipe.
            Assert.Equal(category.Key, Matcher.Match(Matcher.Ingredients[category.DefaultIngredient].Name).Category);
        }
    }

    [Fact]
    public void EveryNameAndAliasMatchesItsOwnIngredientAndEveryExclusionIsExcluded()
    {
        foreach (var ingredient in Dictionary.Ingredients)
            foreach (var word in ingredient.Aliases.Concat(ingredient.WholeNameAliases ?? []).Append(ingredient.Name))
                Assert.True(Matcher.Match(word).Key == ingredient.Key, $"{word} should match {ingredient.Key}");
        Assert.All(Dictionary.Exclusions, exclusion => Assert.Equal(MatchOutcome.Excluded, Matcher.Match(exclusion.Term).Outcome));
        Assert.All(Dictionary.PreparedMarkers, marker => Assert.Equal(MatchOutcome.Excluded, Matcher.Match(marker).Outcome));
        // A recipe title typed in as stock (leftovers) is never taken for a fresh ingredient.
        Assert.All(Data.Recipes, recipe => Assert.NotEqual(MatchOutcome.Matched, Matcher.Match(recipe.Title).Outcome));
    }

    [Fact]
    public void LeafyGreensCommonMeatsTofuAndEggsEachHaveARecipe()
    {
        string[] covered = ["leafy_greens", "head_cabbages", "pork_cuts", "minced_meats", "ribs", "chicken_cuts", "beef_cuts",
            "tofus", "dried_tofus", "eggs"];
        foreach (var ingredient in Dictionary.Ingredients.Where(ingredient => covered.Contains(ingredient.Category)))
        {
            var match = new IngredientMatch(MatchOutcome.Matched, ingredient.Key, ingredient.Category);
            Assert.True(Data.Recipes.Any(recipe => recipe.Ingredients.Any(slot => slot.Accepts(match))), ingredient.Key);
        }
        // Every ingredient except the aromatics that became pantry staples has a recipe.
        Assert.Equal(["garlic", "ginger"], Dictionary.Ingredients.Select(ingredient => new IngredientMatch(MatchOutcome.Matched,
                ingredient.Key, ingredient.Category))
            .Where(match => !Data.Recipes.Any(recipe => recipe.Ingredients.Any(slot => slot.Accepts(match))))
            .Select(match => match.Key!).Order());
    }

    [Fact]
    public void BuyingEveryMissingIngredientByItsShoppingNameCompletesEveryRecipe()
    {
        foreach (var recipe in Data.Recipes)
        {
            var bought = recipe.Ingredients.Select((slot, index) => new StockItem($"{index}", Matcher.ShoppingName(slot), null)).ToArray();
            var recommender = new RecipeRecommender(Matcher, [recipe]);
            var (recommendations, _) = recommender.Recommend(bought, [], new DateOnly(2026, 12, 30));
            Assert.Equal("pantry", recommendations.Mode);
            Assert.Equal(recipe.Ingredients.Length, Assert.Single(recommendations.Recipes).Uses.Length);
        }
    }

    [Fact]
    public void ScallionGingerAndGarlicArePantryStaplesExceptTheScallionOfTwoDishes()
    {
        Assert.Equal(["鹽", "食用油", "醬油", "糖", "米酒", "白胡椒粉", "香油", "太白粉", "烏醋", "青蔥", "薑", "蒜頭"], Data.PantrySeasonings);
        var withAromatics = Data.Recipes.Where(recipe => recipe.Ingredients.Any(slot => Aromatics.ContainsKey(slot.Key)))
            .Select(recipe => (recipe.Id, string.Join(',', recipe.Ingredients.Where(slot => Aromatics.ContainsKey(slot.Key)).Select(slot => slot.Key))));
        Assert.Equal([("scallion-omelet", "scallion"), ("scallion-beef", "scallion")], withAromatics);
        foreach (var recipe in Data.Recipes)
        {
            // 洋蔥 is an onion, not a scallion.
            var text = string.Concat(recipe.Steps).Replace("洋蔥", "");
            var main = recipe.Ingredients.Select(slot => slot.Key).ToHashSet();
            Assert.Equal(text.Contains('蔥') && !main.Contains("scallion"), recipe.Seasonings.Contains("青蔥"));
            Assert.Equal(text.Contains('薑'), recipe.Seasonings.Contains("薑"));
            Assert.Equal(text.Contains('蒜'), recipe.Seasonings.Contains("蒜頭"));
        }
    }

    [Fact]
    public void KetchupAndBroadBeanPasteAreGoneAndTheirDishesWereReplaced()
    {
        Assert.Equal(12, Data.PantrySeasonings.Length);
        Assert.DoesNotContain(Data.Recipes, recipe => recipe.Seasonings.Any(seasoning => seasoning is "番茄醬" or "豆瓣醬") ||
            recipe.Steps.Any(step => step.Contains("番茄醬") || step.Contains("豆瓣醬")));
        Assert.DoesNotContain(Data.Recipes, recipe => recipe.Id is "tomato-beef-stew" or "mapo-tofu" || recipe.Title is "番茄燉牛肉" or "麻婆豆腐");
        var stew = Data.Recipes.Single(recipe => recipe.Id == "carrot-beef-stew");
        Assert.Equal(("紅蘿蔔燉牛肉", "牛肉"), (stew.Title, stew.Group));
        var tofu = Data.Recipes.Single(recipe => recipe.Id == "mushroom-tofu");
        Assert.Equal(("鮮菇燒豆腐", "豆腐"), (tofu.Title, tofu.Group));
        Assert.Contains(tofu.Ingredients, slot => slot.Key == "tofus");
    }

    [Fact]
    public void StewedBeefOnlyTakesStewingCuts()
    {
        Assert.All(new[] { "牛腩", "牛腱", "牛肋條", "牛肉塊", "牛肉", "紅燒用牛肉" }, name => Assert.Equal("beef_stew", Matcher.Match(name).Key));
        Assert.All(new[] { "牛肉片", "牛五花", "牛五花肉", "牛三層肉" }, name => Assert.Equal("beef_slices", Matcher.Match(name).Key));
        var stews = Data.Recipes.Where(recipe => recipe.Steps.Any(step => step.Contains('燉')) &&
            recipe.Ingredients.Any(slot => slot.Key.StartsWith("beef", StringComparison.Ordinal))).ToArray();
        var stew = Assert.Single(stews);
        var beef = Assert.Single(stew.Ingredients, slot => slot.Key.StartsWith("beef", StringComparison.Ordinal));
        Assert.Equal(("beef_stew", "牛腩"), (beef.Key, Matcher.ShoppingName(beef)));
        Assert.False(beef.Accepts(Matcher.Match("牛肉片")));
        Assert.False(beef.Accepts(Matcher.Match("牛五花肉")));
        // 火鍋片 is a neutral phrase, but blanking it must not turn sliced beef into plain 牛肉 (a stewing cut), whether
        // the cut is written next to 牛肉 or separated from it by spaces, brackets or other punctuation.
        var slicedBeef = new[] { "牛肉火鍋片", "冷凍牛肉火鍋片", "(火鍋)牛肉火鍋片", "牛肉（火鍋片）", "牛肉 火鍋片", "牛肉-火鍋片", "【冷凍】牛肉 / 火鍋片", "牛肉薄片", "牛肉（火鍋用薄片）" };
        Assert.All(slicedBeef, name => Assert.Equal("beef_slices", Matcher.Match(name).Key));
        Assert.All(slicedBeef, name => Assert.False(beef.Accepts(Matcher.Match(name)), name));
        Assert.Equal("pork_shoulder", Matcher.Match("梅花豬火鍋片").Key);
        Assert.Equal("pork", Matcher.Match("豬肉火鍋片").Key);
        Assert.All(new[] { "滷牛肉火鍋片", "滷牛肉（火鍋片）" }, name => Assert.Equal(IngredientMatch.Excluded("prepared"), Matcher.Match(name)));
        // Stir-fried beef takes any beef cut, sliced or not, and still buys sliced beef.
        var stirFried = Data.Recipes.Single(recipe => recipe.Id == "scallion-beef").Ingredients.Single(slot => slot.Key == "beef_cuts");
        Assert.All(new[] { "牛肉片", "牛肉絲", "牛腩", "牛肉" }, name => Assert.True(stirFried.Accepts(Matcher.Match(name)), name));
        Assert.Equal("牛肉片", Matcher.ShoppingName(stirFried));
    }

    [Fact]
    public void StepsFollowTheFoodSafetyRules()
    {
        string[] heat = ["炒", "煮", "蒸", "煎", "燙", "燉", "燒", "燜"];
        string[] doneness = ["熟", "變色", "凝固", "開口", "不透明"];
        foreach (var recipe in Data.Recipes)
        {
            var text = string.Concat(recipe.Steps);
            var categories = recipe.Ingredients.Select(slot => slot.IsCategory ? slot.Key : Matcher.Ingredients[slot.Key].Category).ToHashSet();
            Assert.True(heat.Any(text.Contains), $"{recipe.Id} has no cooking step");
            if (categories.Overlaps([.. RawAnimalCategories, "eggs", "mushrooms"]) || categories.Contains("vegetables") && text.Contains("四季豆"))
                Assert.True(doneness.Any(text.Contains), $"{recipe.Id} does not say when it is cooked");
            if (categories.Overlaps(["minced_meats", "chicken_cuts"]))
                Assert.Contains("熟透", text);
            if (recipe.Ingredients.Any(slot => slot.Key == "clam"))
                Assert.True(text.Contains("3–5 分鐘") && text.Contains("丟掉"), recipe.Id);
            if (Regex.IsMatch(text, "(豬肉|雞肉|牛肉|魚片)[^，；。]*切"))
                Assert.Contains("砧板", text);
            if (categories.Overlaps(RawAnimalCategories))
                AssertRawFoodComesLast(recipe, text);
        }
    }

    /// <summary>
    /// Vegetables, aromatics and tofu are prepared before raw meat or seafood, and the step that first handles raw
    /// meat or seafood by hand ends with washing hands.
    /// </summary>
    private static void AssertRawFoodComesLast(Recipe recipe, string text)
    {
        var mentions = FoodMentions(recipe, text);
        var firstRaw = mentions.Where(mention => mention.Raw).Min(mention => mention.At);
        Assert.DoesNotContain(mentions, mention => !mention.Raw && !mention.Egg && mention.First && mention.At > firstRaw);
        var step = recipe.Steps.First(step => FoodMentions(recipe, step).Any(mention => mention.Raw));
        var rest = step[FoodMentions(recipe, step).Where(mention => mention.Raw).Min(mention => mention.At)..];
        if (Regex.IsMatch(rest, "[切抓拌擦剝挑搓鋪]"))
            Assert.Matches("把手[^。]*洗淨", rest);
    }

    private static List<(int At, bool Raw, bool Egg, bool First)> FoodMentions(Recipe recipe, string text)
    {
        var words = Dictionary.Ingredients.SelectMany(ingredient => ingredient.Aliases.Concat(ingredient.WholeNameAliases ?? [])
                .Append(ingredient.Name).Select(word => (Word: word, ingredient.Key, ingredient.Category)))
            .Concat(Dictionary.Categories.Select(category => (Word: category.Name, category.Key, Category: category.Key)))
            .DistinctBy(word => word.Word).OrderByDescending(word => word.Word.Length).ToArray();
        var mentions = new List<(int, bool, bool, bool)>();
        var seen = new HashSet<string>();
        for (var at = 0; at < text.Length;)
        {
            var word = words.FirstOrDefault(word => string.CompareOrdinal(text, at, word.Word, 0, word.Word.Length) == 0);
            if (word.Word is null)
            {
                at++;
                continue;
            }
            var slot = recipe.Ingredients.FirstOrDefault(slot => slot.Key == word.Key || slot.Key == word.Category);
            var seasoning = Aromatics.GetValueOrDefault(word.Key) is { } aromatic && recipe.Seasonings.Contains(aromatic);
            if (slot is not null || seasoning)
            {
                var key = slot?.Key ?? word.Key;
                mentions.Add((at, RawAnimalCategories.Contains(word.Category), word.Category == "eggs", seen.Add(key)));
            }
            at += word.Word.Length;
        }
        return mentions;
    }
}
