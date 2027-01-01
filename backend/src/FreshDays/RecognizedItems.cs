using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using Npgsql;

namespace FreshDays;

internal enum RecognitionSource { Image, Voice, Qr }

/// <summary>
/// An item read from a photo, a recording or QR codes, before suggestions. <paramref name="SpokenLocation"/> is a
/// location the user explicitly said for this item (voice only), or null.
/// </summary>
internal sealed record RecognizedItem(string Name, double Quantity, string Unit, bool QuantityDefaulted,
    string? SpokenLocation = null);

/// <summary>
/// Validates item lists from Gemini and QR codes, then adds storage suggestions. Locations, categories and expiry
/// dates always come from <see cref="InventorySuggestions"/>, except for a location the user explicitly said.
/// </summary>
internal static class RecognizedItems
{
    public const int MaxAiItems = 200;
    public const int MaxQrItems = 50;
    public const int MaxNameLength = 100;
    public const int MaxAiNameLength = 500;
    public const string DefaultUnit = "份";
    public const int FrozenDays = 90;

    /// <summary>
    /// Reads Gemini's <c>{"items": [...]}</c>, or returns null when it is not a valid reply: not JSON, not that shape,
    /// more than <see cref="MaxAiItems"/> items or a name over <see cref="MaxAiNameLength"/> characters. Items with a
    /// blank or unstorable name are dropped; a missing or invalid quantity becomes 1 (flagged) and a missing unit
    /// <see cref="DefaultUnit"/>. Only a voice item keeps its location.
    /// </summary>
    public static IReadOnlyList<RecognizedItem>? FromAi(string text, RecognitionSource source)
    {
        try
        {
            using var document = JsonDocument.Parse(text);
            if (document.RootElement is not { ValueKind: JsonValueKind.Object } root ||
                !root.TryGetProperty("items", out var list) || list.ValueKind != JsonValueKind.Array ||
                list.GetArrayLength() > MaxAiItems)
                return null;

            var items = new List<RecognizedItem>();
            foreach (var element in list.EnumerateArray())
            {
                if (Fields(element) is not { } fields || UnicodeText.Exceeds(fields.Name, MaxAiNameLength))
                    return null;
                if (fields.Name.Length == 0)
                    continue;

                items.Add(new RecognizedItem(fields.Name, fields.Quantity ?? 1, fields.Unit ?? DefaultUnit,
                    fields.Quantity is null, source == RecognitionSource.Voice ? fields.Location : null));
            }
            return items;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    /// <summary>
    /// Reads QR items <c>[{name, quantity, unit}]</c>, or returns null when any of them is unusable: not an object, a
    /// blank, unstorable or overlong name, a missing or invalid quantity, or a missing unit.
    /// </summary>
    public static IReadOnlyList<RecognizedItem>? FromQr(JsonElement list)
    {
        var items = new List<RecognizedItem>();
        foreach (var element in list.EnumerateArray())
        {
            if (Fields(element) is not { Name.Length: > 0, Quantity: { } quantity, Unit: { } unit } fields ||
                UnicodeText.Exceeds(fields.Name, MaxAiNameLength))
                return null;
            items.Add(new RecognizedItem(fields.Name, quantity, unit, false));
        }
        return items;
    }

    /// <summary>
    /// The usable fields of an item object, or null when it is not an object. A name that is not a storable string
    /// reads as empty; a quantity that is not a positive number, a unit that is not storable non-blank text, and a
    /// location other than fridge, freezer or pantry read as null.
    /// </summary>
    private static (string Name, double? Quantity, string? Unit, string? Location)? Fields(JsonElement item)
    {
        if (item.ValueKind != JsonValueKind.Object)
            return null;

        var name = Text(item, "name") ?? "";
        // A number beyond double's range, such as 1e400, reads as infinity.
        var quantity = item.TryGetProperty("quantity", out var value) && value.ValueKind == JsonValueKind.Number &&
            value.GetDouble() is > 0 and <= double.MaxValue and var number ? number : (double?)null;
        var location = Text(item, "location");
        return (name, quantity, Text(item, "unit") is { Length: > 0 } unit ? unit : null,
            InventoryRules.Locations.Contains(location) ? location : null);
    }

    /// <summary>A trimmed string field, or null when it is missing, not a string or holds characters PostgreSQL cannot store.</summary>
    private static string? Text(JsonElement item, string field) =>
        String(item, field)?.Trim() is { } text && !text.Contains('\0') ? text : null;

    /// <summary>
    /// A string field, or null when it is missing, not a string, or not valid UTF-16 (an escaped lone surrogate such as
    /// <c>"\ud800"</c>, which <see cref="JsonElement.GetString"/> refuses to read).
    /// </summary>
    internal static string? String(JsonElement item, string field)
    {
        if (!item.TryGetProperty(field, out var value) || value.ValueKind != JsonValueKind.String)
            return null;

        try
        {
            return value.GetString();
        }
        catch (InvalidOperationException)
        {
            return null;
        }
    }

    /// <summary>
    /// The recognition response: each item with suggestions from the household's history and the preset table,
    /// looked up at most <see cref="InventorySuggestions.MaxNames"/> names at a time and merged back in order. Names
    /// over <see cref="MaxNameLength"/> characters are not looked up; they get a <see cref="Placeholder"/> and a warning.
    /// </summary>
    public static async Task<JsonObject> Response(NpgsqlTransaction transaction, Guid householdId, RecognitionSource source,
        IReadOnlyList<RecognizedItem> items, DateOnly today, RecognitionQuota quota, CancellationToken cancellationToken)
    {
        var names = items.Where(item => !UnicodeText.Exceeds(item.Name, MaxNameLength)).Select(item => item.Name).ToArray();
        var suggestions = new Queue<InventorySuggestion>();
        foreach (var chunk in names.Chunk(InventorySuggestions.MaxNames))
            foreach (var suggestion in await InventorySuggestions.Suggest(transaction, householdId, chunk, today, cancellationToken))
                suggestions.Enqueue(suggestion);

        var tooLong = names.Length < items.Count;
        return new JsonObject
        {
            ["source"] = source.ToString().ToLowerInvariant(),
            ["date"] = Date(today),
            ["items"] = new JsonArray(items.Select(item => (JsonNode)(UnicodeText.Exceeds(item.Name, MaxNameLength)
                ? Item(item with { SpokenLocation = null }, Placeholder(item.Name), today)
                : Item(item, suggestions.Dequeue(), today))).ToArray()),
            ["warnings"] = tooLong ? new JsonArray("name_too_long") : new JsonArray(),
            ["quota"] = JsonSerializer.SerializeToNode(quota, JsonSerializerOptions.Web),
        };
    }

    /// <summary>
    /// One response item. A spoken location overrides the suggested one: the same location keeps the suggested expiry
    /// date, the freezer gets the preset's frozen shelf life (at least <see cref="FrozenDays"/> days), and any other
    /// location no date, as when shopping items move into a location other than the suggested one.
    /// </summary>
    private static JsonObject Item(RecognizedItem item, InventorySuggestion suggestion, DateOnly today)
    {
        var location = item.SpokenLocation ?? suggestion.Location;
        var expiresAt = location == suggestion.Location ? suggestion.ExpiresAt
            : location == "freezer" ? Date(today.AddDays(Math.Max(InventoryPresets.Match(item.Name)?.Days ?? 0, FrozenDays)))
            : null;
        return new JsonObject
        {
            ["name"] = item.Name,
            ["quantity"] = item.Quantity,
            ["unit"] = item.Unit,
            ["quantityDefaulted"] = item.QuantityDefaulted,
            ["location"] = location,
            ["locationSource"] = item.SpokenLocation is null ? "suggested" : "spoken",
            ["category"] = suggestion.Category,
            ["expiresAt"] = expiresAt,
            ["suggestionSource"] = suggestion.Source,
        };
    }

    /// <summary>
    /// What a name over <see cref="MaxNameLength"/> characters gets instead of suggestions, whatever was said: the
    /// fridge, the other category and no expiry date, until the user shortens it.
    /// </summary>
    private static InventorySuggestion Placeholder(string name) => new(name, "fridge", "other", null, null, "none");

    private static string Date(DateOnly date) => date.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
}
