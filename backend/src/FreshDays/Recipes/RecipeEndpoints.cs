using System.Globalization;
using System.Text.Json;
using Npgsql;

namespace FreshDays;

internal static class RecipeEndpoints
{
    /// <summary>
    /// <c>GET /{householdId}/recipes/recommendations</c>: read-only, with the same access rules as reading the inventory.
    /// The inventory (not used up) and the whole shopping list are read in one transaction that changes nothing.
    /// </summary>
    public static void MapRecipes(this RouteGroupBuilder routes) =>
        routes.MapGet("/{householdId:guid}/recipes/recommendations", (HttpContext context, Guid householdId,
            NpgsqlDataSource source, TimeProvider clock, ILogger<RecipeRecommender> logger) =>
            HouseholdAccess.Run(source, new HouseholdActor(householdId, AppSessions.UserId(context.User)),
                async (transaction, cancellationToken) =>
                {
                    var inventory = await new InventoryStore(transaction, householdId, clock.GetUtcNow(), cancellationToken)
                        .List(new InventoryFilter());
                    var shopping = await ShoppingStore.Read(transaction, householdId, cancellationToken);
                    var (recommendations, counts) = RecipeRecommender.Default.Recommend(Items(inventory,
                            item => new StockItem(Id(item), Name(item), ExpiryDate(item))),
                        Items(shopping, item => new ShoppingItem(Id(item), Name(item))), InventorySuggestions.Today(clock));
                    logger.LogInformation(
                        "Recipe recommendations for household {HouseholdId}: mode {Mode}, {Inventory} active items, " +
                        "{Matched} matched, {Excluded} excluded, {Unmatched} unmatched, {Recipes} recipes",
                        householdId, recommendations.Mode, counts.Inventory, counts.Matched, counts.Excluded,
                        counts.Unmatched, recommendations.Recipes.Count);
                    return Results.Ok(recommendations);
                }, () => Results.Forbid(), context.RequestAborted));

    private static T[] Items<T>(string json, Func<JsonElement, T> read)
    {
        using var document = JsonDocument.Parse(json);
        return [.. document.RootElement.EnumerateArray().Select(read)];
    }

    private static string Id(JsonElement item) => item.GetProperty("id").GetString()!;

    private static string Name(JsonElement item) => item.GetProperty("name").GetString()!;

    /// <summary>A yyyy-MM-dd expiry date; anything else (missing, null, another type, an invalid date) is none.</summary>
    private static DateOnly? ExpiryDate(JsonElement item) =>
        item.TryGetProperty("expiresAt", out var value) && value.ValueKind == JsonValueKind.String &&
        DateOnly.TryParseExact(value.GetString(), "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var date)
            ? date : null;
}
