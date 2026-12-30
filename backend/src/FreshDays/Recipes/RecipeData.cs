using System.Text.Json;

namespace FreshDays;

/// <summary>The ingredient dictionary, <c>Data/ingredients.json</c>. Every word is stored already normalized.</summary>
internal sealed record IngredientData(
    IngredientNormalization Normalization,
    IngredientCategory[] Categories,
    IngredientEntry[] Ingredients,
    SpeciesGuard SpeciesGuard,
    string[] PreparedMarkers,
    IngredientExclusion[] Exclusions,
    GenericAlias[]? GenericAliases = null);

internal sealed record IngredientNormalization(
    Dictionary<string, string> CharMap,
    string[] NeutralPhrases,
    UsageNotes UsageNotes,
    string[] DietaryLabels,
    WholeNameRules WholeName);

/// <summary>Usage notes blanked anywhere (<c>湯用</c>), or only when they are a whole segment (<c>(火鍋)</c>).</summary>
internal sealed record UsageNotes(string[] Phrases, string[] Segments);

/// <summary>What is stripped from a name before it is compared with a single-character alias.</summary>
internal sealed record WholeNameRules(string[] Brackets, string[] QuantityUnits, string[] PackagingWords);

/// <summary>A group of ingredients a recipe can ask for as a whole; a missing one is bought as its default ingredient.</summary>
internal sealed record IngredientCategory(string Key, string Name, string DefaultIngredient);

/// <summary>
/// One ingredient. <see cref="Species"/> names the animal of meat and seafood; <see cref="WholeNameAliases"/> are
/// single characters that only count when they are the whole name.
/// </summary>
internal sealed record IngredientEntry(string Key, string Name, string Category, string? Species, string[] Aliases,
    string[]? WholeNameAliases);

/// <summary>
/// A generic alias (牛肉) that only keeps its ingredient when the name has no cut marker; otherwise the name goes to
/// the first cut whose marker appears anywhere in the normalized, unblanked name.
/// </summary>
internal sealed record GenericAlias(string Alias, GenericCut[] Cuts);

/// <summary>Words that say how the meat is cut or used (片, 火鍋, 絲…), and the ingredient they make it.</summary>
internal sealed record GenericCut(string[] Markers, string Ingredient);

/// <summary>Animal names, and the vegetarian or plant-based markers that turn a meat word into a substitute.</summary>
internal sealed record SpeciesGuard(string[] Species, string[] SubstituteMarkers);

/// <summary>
/// A word that is not cooking stock. It competes with aliases for the last position, or excludes a name wherever it
/// appears when <see cref="Anywhere"/> is set.
/// </summary>
internal sealed record IngredientExclusion(string Term, string Reason, bool Anywhere);

/// <summary>The built-in recipes, <c>Data/recipes.json</c>.</summary>
internal sealed record RecipeData(string[] PantrySeasonings, Recipe[] Recipes);

/// <summary>A home-style recipe. <see cref="Group"/> is only used to review the content.</summary>
internal sealed record Recipe(string Id, string Title, string Group, RecipeIngredient[] Ingredients, string[] Seasonings,
    string[] Steps);

/// <summary>
/// A main ingredient: exactly one of a single <see cref="Ingredient"/> or a whole <see cref="Category"/>.
/// <see cref="Amount"/> is for people; recommendations only check whether an item is in stock.
/// </summary>
internal sealed record RecipeIngredient(string? Ingredient, string? Category, string Amount)
{
    public bool IsCategory => Ingredient is null;

    /// <summary>The ingredient or category key, the <c>missing.key</c> of the API.</summary>
    public string Key => Ingredient ?? Category!;

    public bool Accepts(IngredientMatch match) => IsCategory ? match.Category == Category : match.Key == Ingredient;
}

/// <summary>Reads the data files embedded in the FreshDays assembly, so every build and publish carries them.</summary>
internal static class EmbeddedRecipeData
{
    public static T Read<T>(string file)
    {
        using var stream = typeof(EmbeddedRecipeData).Assembly.GetManifestResourceStream($"FreshDays.Data.{file}")!;
        return JsonSerializer.Deserialize<T>(stream, JsonSerializerOptions.Web)!;
    }
}
