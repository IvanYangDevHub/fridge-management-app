using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace FreshDays;

/// <summary>
/// Text steps of the ingredient matching rules (see <see cref="IngredientMatcher"/>): normalization, separators and
/// segments, blanking neutral words, and the core of a name compared with single-character aliases.
/// Positions always refer to the normalized string; blanking keeps them in place.
/// </summary>
internal sealed class IngredientText
{
    // Unicode categories Z*, P*, S* and Cc separate segments; letters, marks, numbers, Cf, Co and Cn do not.
    private const int SeparatorCategories =
        1 << (int)UnicodeCategory.SpaceSeparator | 1 << (int)UnicodeCategory.LineSeparator |
        1 << (int)UnicodeCategory.ParagraphSeparator | 1 << (int)UnicodeCategory.Control |
        1 << (int)UnicodeCategory.ConnectorPunctuation | 1 << (int)UnicodeCategory.DashPunctuation |
        1 << (int)UnicodeCategory.OpenPunctuation | 1 << (int)UnicodeCategory.ClosePunctuation |
        1 << (int)UnicodeCategory.InitialQuotePunctuation | 1 << (int)UnicodeCategory.FinalQuotePunctuation |
        1 << (int)UnicodeCategory.OtherPunctuation | 1 << (int)UnicodeCategory.MathSymbol |
        1 << (int)UnicodeCategory.CurrencySymbol | 1 << (int)UnicodeCategory.ModifierSymbol |
        1 << (int)UnicodeCategory.OtherSymbol;

    private readonly Dictionary<char, char> charMap;
    private readonly string[] blankPhrases;
    private readonly string[] keptWords;
    private readonly HashSet<string> usageSegments;
    private readonly HashSet<char> openBrackets;
    private readonly HashSet<char> closeBrackets;
    private readonly Regex quantity;
    private readonly string[] packagingWords;

    /// <param name="words">Dictionary words; one that contains a blanked phrase (牛肉火鍋片) is kept whole by <see cref="Blank"/>, even when separators split it.</param>
    public IngredientText(IngredientNormalization rules, IEnumerable<string> words)
    {
        charMap = rules.CharMap.ToDictionary(pair => pair.Key[0], pair => pair.Value[0]);
        // Blanking searches the unblanked string, so overlapping phrases are all covered whatever their order.
        blankPhrases = [.. rules.NeutralPhrases.Concat(rules.DietaryLabels).Concat(rules.UsageNotes.Phrases).Select(Normalize)];
        usageSegments = [.. rules.UsageNotes.Segments.Select(Normalize)];
        keptWords = [.. words.Select(Normalize).Where(word => blankPhrases.Any(word.Contains))];
        openBrackets = [.. rules.WholeName.Brackets.Select(pair => pair[0])];
        closeBrackets = [.. rules.WholeName.Brackets.Select(pair => pair[1])];
        packagingWords = Longest(rules.WholeName.PackagingWords.Select(Normalize));
        // ASCII digits may stand alone ("蛋 10"); Chinese numerals need a unit ("一把"), so 三星蔥 keeps its 三.
        var units = string.Join('|', Longest(rules.WholeName.QuantityUnits.Select(Normalize)).Select(Regex.Escape));
        quantity = new Regex($@"(?:[x×*]\s*[0-9]+\s*(?:{units})?|[0-9]+(?:\.[0-9]+)?\s*(?:{units})?|(?:[0-9]+(?:\.[0-9]+)?|[一二兩三四五六七八九十百半幾]+)\s*(?:{units}))",
            RegexOptions.CultureInvariant);
    }

    /// <summary>NFKC, invariant lower case, then the variant-character map (臺→台, 葱→蔥…).</summary>
    public string Normalize(string text)
    {
        var chars = text.Normalize(NormalizationForm.FormKC).ToLowerInvariant().ToCharArray();
        for (var i = 0; i < chars.Length; i++)
            chars[i] = charMap.GetValueOrDefault(chars[i], chars[i]);
        return new string(chars);
    }

    /// <summary>Marks every UTF-16 unit of a separator code point, so a symbol outside the BMP (an emoji) separates too.</summary>
    public static bool[] Separators(string text)
    {
        var separators = new bool[text.Length];
        var at = 0;
        foreach (var rune in text.EnumerateRunes())
        {
            Array.Fill(separators, (SeparatorCategories >> (int)Rune.GetUnicodeCategory(rune) & 1) == 1, at,
                rune.Utf16SequenceLength);
            at += rune.Utf16SequenceLength;
        }
        return separators;
    }

    /// <summary>Start and end of every segment: each maximal run of non-separator characters.</summary>
    public static List<(int Start, int End)> Segments(string text)
    {
        var separators = Separators(text);
        var segments = new List<(int, int)>();
        var start = -1;
        for (var i = 0; i <= text.Length; i++)
        {
            if (i < text.Length && !separators[i])
            {
                if (start < 0)
                    start = i;
            }
            else if (start >= 0)
            {
                segments.Add((start, i));
                start = -1;
            }
        }
        return segments;
    }

    /// <summary>
    /// Replaces neutral phrases, dietary labels and usage notes with spaces wherever they appear, then every segment
    /// that is only a usage word ("(火鍋)"). Both look at the unblanked string. A dictionary word that contains such a
    /// phrase is put back, even across separators, so 牛肉火鍋片 and 牛肉（火鍋片） keep their cut instead of leaving 牛肉.
    /// </summary>
    public string Blank(string text)
    {
        var chars = text.ToCharArray();
        foreach (var phrase in blankPhrases)
            for (var at = text.IndexOf(phrase, StringComparison.Ordinal); at >= 0;
                 at = text.IndexOf(phrase, at + phrase.Length, StringComparison.Ordinal))
                Array.Fill(chars, ' ', at, phrase.Length);
        foreach (var (start, end) in Segments(text))
            if (usageSegments.Contains(text[start..end]))
                Array.Fill(chars, ' ', start, end - start);
        // Kept words are looked up with separators removed, so 牛肉（火鍋片） and 牛肉 / 火鍋片 read like 牛肉火鍋片.
        // The word is written back whole from its first character; the rest of its span becomes spaces.
        var separators = Separators(text);
        int[] joinedAt = [.. Enumerable.Range(0, text.Length).Where(i => !separators[i])];
        var joined = string.Concat(joinedAt.Select(i => text[i]));
        foreach (var word in keptWords)
            for (var at = joined.IndexOf(word, StringComparison.Ordinal); at >= 0;
                 at = joined.IndexOf(word, at + word.Length, StringComparison.Ordinal))
            {
                var start = joinedAt[at];
                Array.Fill(chars, ' ', start, joinedAt[at + word.Length - 1] + 1 - start);
                word.CopyTo(chars.AsSpan(start));
            }
        return new string(chars);
    }

    /// <summary>
    /// What is left for single-character aliases: the text outside every bracket (any kind, any nesting), without
    /// quantities, units, packaging words and separators. "蛋 10入", "【有機】蛋" and "蔥(三星蔥)" all leave one character.
    /// </summary>
    public string Core(string text)
    {
        var outside = new StringBuilder();
        var depth = 0;
        foreach (var ch in text)
        {
            if (openBrackets.Contains(ch))
                depth++;
            else if (closeBrackets.Contains(ch))
                depth = Math.Max(depth - 1, 0);
            else if (depth == 0)
                outside.Append(ch);
        }

        var core = quantity.Replace(outside.ToString(), " ");
        foreach (var word in packagingWords)
            core = core.Replace(word, " ", StringComparison.Ordinal);
        var separators = Separators(core);
        return string.Concat(core.Where((_, i) => !separators[i]));
    }

    private static string[] Longest(IEnumerable<string> words) => [.. words.OrderByDescending(word => word.Length)];
}
