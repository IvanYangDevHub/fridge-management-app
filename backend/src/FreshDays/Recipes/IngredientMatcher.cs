namespace FreshDays;

internal enum MatchOutcome { Matched, Excluded, Unmatched }

/// <summary>
/// The result of matching a name: an ingredient and its category, an exclusion with its reason code (prepared food,
/// drinks, snacks, processed food, seasonings, or words left out on purpose), or nothing.
/// </summary>
internal sealed record IngredientMatch(MatchOutcome Outcome, string? Key = null, string? Category = null, string? Reason = null)
{
    public static readonly IngredientMatch Unmatched = new(MatchOutcome.Unmatched);

    public static IngredientMatch Excluded(string reason) => new(MatchOutcome.Excluded, Reason: reason);
}

/// <summary>
/// Matches inventory and shopping names against the ingredient dictionary. Separate from <see cref="InventoryPresets"/>;
/// it would rather miss a name than mistake it. The steps run in order and the first one to decide wins:
/// <list type="number">
/// <item>normalize (<see cref="IngredientText.Normalize"/>) and blank neutral words (<see cref="IngredientText.Blank"/>);</item>
/// <item>a prepared-food marker, or an exclusion marked <c>anywhere</c>, anywhere in the name excludes it;</item>
/// <item>with two or more segments, a segment whose last word is an exclusion excludes the name;</item>
/// <item>a single-character alias matches when it is the whole core of the name and no segment names another food;</item>
/// <item>otherwise the word that ends last wins, then the longest (<see cref="LastWord"/>); a generic alias (牛肉) gives
/// way to another alias of the same animal in the name (<see cref="Specific"/>), and otherwise moves to a cut when the
/// unblanked name has one of its markers (<see cref="Cut"/>);</item>
/// <item>meat and seafood must not be a substitute nor name another animal elsewhere (<see cref="Guard"/>).</item>
/// </list>
/// </summary>
internal sealed class IngredientMatcher
{
    public static IngredientMatcher Default { get; } = new(EmbeddedRecipeData.Read<IngredientData>("ingredients.json"));

    private readonly IngredientText text;
    private readonly string[] preparedMarkers;
    private readonly (string Term, string Reason)[] anywhere;
    private readonly string[] species;
    private readonly string[] substituteMarkers;
    private readonly Word[] words;
    private readonly Dictionary<string, IngredientEntry> wholeNames;
    private readonly Dictionary<string, (string[] Markers, IngredientEntry Ingredient)[]> genericAliases;

    public IngredientMatcher(IngredientData data)
    {
        text = new IngredientText(data.Normalization);
        Ingredients = data.Ingredients.ToDictionary(ingredient => ingredient.Key);
        Categories = data.Categories.ToDictionary(category => category.Key);
        preparedMarkers = [.. data.PreparedMarkers.Select(text.Normalize)];
        // Longest first, so 沙拉油 (seasoning) is found before 沙拉 (prepared).
        anywhere = [.. data.Exclusions.Where(exclusion => exclusion.Anywhere)
            .Select(exclusion => (text.Normalize(exclusion.Term), exclusion.Reason)).OrderByDescending(term => term.Item1.Length)];
        species = [.. data.SpeciesGuard.Species.Select(text.Normalize)];
        substituteMarkers = [.. data.SpeciesGuard.SubstituteMarkers.Select(text.Normalize)];
        // Candidates in tie-break order: when two words end at the same place the longer wins, then an exclusion, then
        // the one listed first. LastWord keeps the first candidate that ends furthest.
        words = [.. data.Ingredients.SelectMany(ingredient => ingredient.Aliases.Select(alias => new Word(text.Normalize(alias), ingredient, null)))
            .Concat(data.Exclusions.Where(exclusion => !exclusion.Anywhere)
                .Select(exclusion => new Word(text.Normalize(exclusion.Term), null, exclusion.Reason)))
            .OrderByDescending(word => word.Term.Length).ThenBy(word => word.Ingredient is not null)];
        wholeNames = data.Ingredients.SelectMany(ingredient => (ingredient.WholeNameAliases ?? [])
            .Select(alias => (Alias: text.Normalize(alias), Ingredient: ingredient)))
            .ToDictionary(pair => pair.Alias, pair => pair.Ingredient);
        genericAliases = (data.GenericAliases ?? []).ToDictionary(generic => text.Normalize(generic.Alias),
            generic => generic.Cuts.Select(cut => (cut.Markers.Select(text.Normalize).ToArray(), Ingredients[cut.Ingredient])).ToArray());
    }

    public IReadOnlyDictionary<string, IngredientEntry> Ingredients { get; }
    public IReadOnlyDictionary<string, IngredientCategory> Categories { get; }

    /// <summary>The name to put on the shopping list for a missing main ingredient; a category buys its default.</summary>
    public string ShoppingName(RecipeIngredient slot) =>
        Ingredients[slot.Ingredient ?? Categories[slot.Category!].DefaultIngredient].Name;

    public IngredientMatch Match(string name)
    {
        var normalized = text.Normalize(name);
        var value = text.Blank(normalized);
        if (preparedMarkers.Any(value.Contains))
            return IngredientMatch.Excluded("prepared");
        if (anywhere.FirstOrDefault(exclusion => value.Contains(exclusion.Term)).Reason is { } anywhereReason)
            return IngredientMatch.Excluded(anywhereReason);

        var segments = IngredientText.Segments(value);
        Word?[] segmentWords = segments.Count > 1 ? [.. segments.Select(segment => LastWord(value[segment.Start..segment.End]))] : [];
        if (segmentWords.FirstOrDefault(word => word?.Reason is not null)?.Reason is { } segmentReason)
            return IngredientMatch.Excluded(segmentReason);

        var core = text.Core(value);
        if (wholeNames.TryGetValue(core, out var whole) &&
            segmentWords.All(word => word is null || word.Ingredient == whole))
            return Guard(value, whole, core);

        return Specific(value, LastWord(value)) switch
        {
            { Ingredient: { } ingredient } word => Guard(value, Cut(normalized, ingredient, word.Term), word.Term),
            { Reason: { } reason } => IngredientMatch.Excluded(reason),
            _ => IngredientMatch.Unmatched,
        };
    }

    /// <summary>
    /// A generic alias gives way to any other alias of the same animal anywhere in the name, which then wins by the
    /// usual order, so a cut written out beats a trailing 牛肉 such as an origin note: 牛五花（澳洲牛肉） is sliced beef.
    /// </summary>
    private Word? Specific(string value, Word? word) =>
        word is { Ingredient.Species: { } own } && genericAliases.ContainsKey(word.Term) &&
        LastWord(value, other => other.Ingredient?.Species == own && other.Term != word.Term) is { } specific
            ? specific
            : word;

    /// <summary>The candidate whose last occurrence ends furthest; see the tie-break order in the constructor.</summary>
    private Word? LastWord(string value, Func<Word, bool>? candidate = null)
    {
        Word? best = null;
        var bestEnd = -1;
        foreach (var word in words)
        {
            if (candidate is not null && !candidate(word))
                continue;
            var at = LastMatch(value, word.Term);
            if (at >= 0 && at + word.Term.Length > bestEnd)
            {
                best = word;
                bestEnd = at + word.Term.Length;
            }
        }
        return best;
    }

    /// <summary>
    /// When the matched word is a generic alias, the first cut with a marker anywhere in the normalized name, before
    /// blanking, so 牛肉薄片, 牛肉（火鍋片） and 火鍋用牛肉 are all sliced beef; a plain 牛肉 keeps its ingredient.
    /// </summary>
    private IngredientEntry Cut(string normalized, IngredientEntry ingredient, string term) =>
        genericAliases.TryGetValue(term, out var cuts) &&
        cuts.FirstOrDefault(cut => cut.Markers.Any(normalized.Contains)).Ingredient is { } cut ? cut : ingredient;

    /// <summary>
    /// Meat and seafood (an ingredient with a species): a vegetarian or plant-based marker anywhere excludes the name,
    /// and another animal's name outside the matched word leaves it unmatched, since it is unclear which meat it is.
    /// </summary>
    private IngredientMatch Guard(string value, IngredientEntry ingredient, string term)
    {
        var matched = new IngredientMatch(MatchOutcome.Matched, ingredient.Key, ingredient.Category);
        if (ingredient.Species is not { } own)
            return matched;
        if (substituteMarkers.Any(value.Contains))
            return IngredientMatch.Excluded("processed");

        var at = LastMatch(value, term);
        var rest = string.Concat(value.AsSpan(0, at), new string(' ', term.Length), value.AsSpan(at + term.Length));
        return species.Any(animal => animal != own && rest.Contains(animal)) ? IngredientMatch.Unmatched : matched;
    }

    /// <summary>
    /// Start of the last occurrence of <paramref name="term"/>, or -1. A term that starts (ends) with an ASCII letter
    /// must not follow (precede) another ASCII letter, so a菜 is not found inside an English word.
    /// </summary>
    private static int LastMatch(string value, string term)
    {
        var end = value.Length;
        while (true)
        {
            var at = value.AsSpan(0, end).LastIndexOf(term);
            if (at < 0 || !(char.IsAsciiLetter(term[0]) && AsciiLetterAt(value, at - 1)) &&
                !(char.IsAsciiLetter(term[^1]) && AsciiLetterAt(value, at + term.Length)))
                return at;
            end = at + term.Length - 1;
        }
    }

    private static bool AsciiLetterAt(string value, int index) =>
        (uint)index < (uint)value.Length && char.IsAsciiLetter(value[index]);

    /// <summary>A competing word: an ingredient alias, or an exclusion term with its reason code.</summary>
    private sealed record Word(string Term, IngredientEntry? Ingredient, string? Reason);
}
