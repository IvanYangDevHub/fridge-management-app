using System.Globalization;

namespace FreshDays;

/// <summary>An inventory item that is not used up. <see cref="ExpiresAt"/> is null when missing or not a valid date.</summary>
internal sealed record StockItem(string Id, string Name, DateOnly? ExpiresAt);

internal sealed record ShoppingItem(string Id, string Name);

/// <summary>The API response of <c>GET /api/households/{id}/recipes/recommendations</c>.</summary>
internal sealed record RecipeRecommendations(string Mode, string Date, IReadOnlyList<RecommendedRecipe> Recipes);

internal sealed record RecommendedRecipe(string Id, string Title, string[] Steps, RecipeUse[] Uses, RecipeMissing[] Missing,
    string[] Seasonings);

internal sealed record RecipeUse(string InventoryId, string Name, string? ExpiresAt);

internal sealed record RecipeMissing(string Key, string Name, string[] ShoppingIds);

/// <summary>Counts for the log; names are never logged.</summary>
internal sealed record RecommendationCounts(int Inventory, int Matched, int Excluded, int Unmatched);

/// <summary>
/// Recommends up to three built-in recipes from a household's stock. Only presence counts, not quantity.
/// <list type="bullet">
/// <item>Expired items (before today in Taipei) are left out; items without a valid expiry date are ordinary stock.</item>
/// <item><c>expiring</c>: recipes using at least one item expiring from today to today + 3 days, with up to two missing
/// main ingredients; fewer missing first, then the earliest expiry, then more expiring items used.</item>
/// <item><c>pantry</c> (no expiring item at all) and <c>fallback</c> (expiring items, matched or not, but no
/// <c>expiring</c> recipe): only recipes with nothing missing, rotated by the date.</item>
/// <item><c>none</c>: nothing to recommend.</item>
/// </list>
/// Each main ingredient takes the earliest-expiring free item that fits (dated before undated, then by id); single
/// ingredients are filled before whole categories, and one item fills at most one of them.
/// </summary>
internal sealed class RecipeRecommender(IngredientMatcher matcher, IReadOnlyList<Recipe> recipes)
{
    public const int ExpiringDays = 3;
    public const int MaxMissing = 2;
    public const int MaxRecipes = 3;

    public static RecipeRecommender Default { get; } =
        new(IngredientMatcher.Default, EmbeddedRecipeData.Read<RecipeData>("recipes.json").Recipes);

    public (RecipeRecommendations Recommendations, RecommendationCounts Counts) Recommend(IReadOnlyList<StockItem> inventory,
        IReadOnlyList<ShoppingItem> shopping, DateOnly today)
    {
        var matched = inventory.Select(item => (Item: item, Match: matcher.Match(item.Name))).ToArray();
        var counts = new RecommendationCounts(inventory.Count, Count(MatchOutcome.Matched), Count(MatchOutcome.Excluded),
            Count(MatchOutcome.Unmatched));
        var lastExpiring = today.AddDays(ExpiringDays);
        var fresh = matched.Where(entry => !(entry.Item.ExpiresAt < today)).ToArray();
        var stock = fresh.Where(entry => entry.Match.Outcome == MatchOutcome.Matched)
            .Select(entry => new Stock(entry.Item, entry.Match, entry.Item.ExpiresAt <= lastExpiring))
            .OrderBy(entry => entry.Item.ExpiresAt is null).ThenBy(entry => entry.Item.ExpiresAt)
            .ThenBy(entry => entry.Item.Id, StringComparer.Ordinal).ToArray();
        var plans = recipes.Select(recipe => Assign(recipe, stock)).ToArray();

        var expiring = plans.Where(plan => plan.ExpiringUses > 0 && plan.Missing.Length <= MaxMissing)
            .OrderBy(plan => plan.Missing.Length).ThenBy(plan => plan.Uses[0].Item.ExpiresAt)
            .ThenByDescending(plan => plan.ExpiringUses).ToArray();
        var complete = Rotate(plans.Where(plan => plan.Missing.Length == 0).ToArray(), today);
        var (mode, ranked) = expiring.Length > 0 ? ("expiring", expiring)
            : complete.Length == 0 ? ("none", complete)
            : fresh.Any(entry => entry.Item.ExpiresAt <= lastExpiring) ? ("fallback", complete)
            : ("pantry", complete);

        var shoppingMatches = shopping.Select(item => (item.Id, Match: matcher.Match(item.Name))).ToArray();
        var chosen = Diverse(ranked).Select(plan => new RecommendedRecipe(plan.Recipe.Id, plan.Recipe.Title, plan.Recipe.Steps,
            [.. plan.Uses.Select(use => new RecipeUse(use.Item.Id, use.Item.Name,
                use.Item.ExpiresAt?.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture)))],
            [.. plan.Missing.Select(slot => new RecipeMissing(slot.Key, matcher.ShoppingName(slot),
                [.. shoppingMatches.Where(item => slot.Accepts(item.Match)).Select(item => item.Id)]))],
            plan.Recipe.Seasonings));
        return (new RecipeRecommendations(mode, today.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture), [.. chosen]), counts);

        int Count(MatchOutcome outcome) => matched.Count(entry => entry.Match.Outcome == outcome);
    }

    /// <summary>
    /// Fills single ingredients first, then whole categories, each with the first free item in <paramref name="stock"/>
    /// order. Uses keep that order, so expiring items come first; missing slots keep the recipe's order.
    /// </summary>
    private static Plan Assign(Recipe recipe, Stock[] stock)
    {
        var free = stock.ToList();
        var filled = new Stock?[recipe.Ingredients.Length];
        foreach (var slot in Enumerable.Range(0, recipe.Ingredients.Length).OrderBy(index => recipe.Ingredients[index].IsCategory))
        {
            filled[slot] = free.FirstOrDefault(entry => recipe.Ingredients[slot].Accepts(entry.Match));
            free.Remove(filled[slot]!);
        }
        return new Plan(recipe, [.. stock.Where(filled.Contains)],
            [.. recipe.Ingredients.Where((_, index) => filled[index] is null)]);
    }

    /// <summary>The same day keeps the same order; the next day starts one recipe later.</summary>
    private static Plan[] Rotate(Plan[] plans, DateOnly today)
    {
        var shift = plans.Length == 0 ? 0 : today.DayNumber % plans.Length;
        return [.. plans[shift..], .. plans[..shift]];
    }

    /// <summary>
    /// Takes up to <see cref="MaxRecipes"/> in order, recipes with nothing missing before those missing something. Within
    /// each of the two groups it takes one per main ingredient (the ingredient of a recipe's first use) first, then fills
    /// the remaining places in order.
    /// </summary>
    private static List<Plan> Diverse(Plan[] ranked)
    {
        var chosen = new List<Plan>();
        foreach (var group in ranked.GroupBy(plan => plan.Missing.Length > 0).OrderBy(group => group.Key))
        {
            var mains = new HashSet<string>();
            var picks = group.Where(plan => mains.Add(plan.Uses[0].Match.Key!)).Take(MaxRecipes - chosen.Count).ToList();
            picks.AddRange([.. group.Except(picks).Take(MaxRecipes - chosen.Count - picks.Count)]);
            chosen.AddRange(picks);
        }
        return chosen;
    }

    private sealed record Stock(StockItem Item, IngredientMatch Match, bool Expiring);

    private sealed record Plan(Recipe Recipe, Stock[] Uses, RecipeIngredient[] Missing)
    {
        public int ExpiringUses { get; } = Uses.Count(use => use.Expiring);
    }
}
