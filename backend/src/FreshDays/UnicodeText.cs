namespace FreshDays;

/// <summary>Length limits counted in Unicode code points, matching the frontend's Array.from(value).length.</summary>
internal static class UnicodeText
{
    public static bool Exceeds(string value, int maxRunes) => value.EnumerateRunes().Skip(maxRunes).Any();

    public static string Truncate(string value, int maxRunes)
    {
        var end = 0;
        var count = 0;
        foreach (var rune in value.EnumerateRunes())
        {
            if (count++ == maxRunes)
                return value[..end];
            end += rune.Utf16SequenceLength;
        }
        return value;
    }
}
