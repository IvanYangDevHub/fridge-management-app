using System.Text.Json;
using System.Text.Json.Nodes;
using Npgsql;

namespace FreshDays;

/// <summary>
/// One bought shopping item to move into inventory. Null fields were not provided. <paramref name="ExpiresAtGiven"/>
/// tells an explicit <c>expiresAt: null</c> (no expiry date) apart from an omitted one, which only matters when
/// missing fields are filled from suggestions.
/// </summary>
internal sealed record ShoppingConversionItem(string? ShoppingItemId, long? ShoppingItemVersion, string? Name = null,
    double? Quantity = null, string? Unit = null, string? Location = null, string? Category = null,
    string? ExpiresAt = null, bool ExpiresAtGiven = false);

/// <summary>Raised when requested shopping items are missing or changed; nothing was written.</summary>
internal sealed class ShoppingConversionConflict(IReadOnlyList<string> shoppingItemIds) : HouseholdDataException(
    $"採買項目不存在或已被修改，請重新讀取採買清單後再試。衝突的 shoppingItemId：{string.Join("、", shoppingItemIds)}")
{
    public IReadOnlyList<string> ShoppingItemIds { get; } = shoppingItemIds;
}

/// <summary>
/// Moves bought shopping items into inventory in one all-or-nothing step, shared by the REST API and MCP tools.
/// Every item becomes a new inventory batch (never merged into a same-named one) and its shopping item is deleted.
/// </summary>
internal static class ShoppingConversion
{
    public const int MaxItems = 50;

    /// <summary>Returns why a conversion request is invalid, or null when it can be attempted.</summary>
    public static string? Problem(IReadOnlyList<ShoppingConversionItem>? items)
    {
        if (items is not { Count: > 0 and <= MaxItems })
            return $"items 必須包含 1 到 {MaxItems} 個採買項目。";

        var ids = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in items)
        {
            if (!HouseholdAccess.ValidId(item.ShoppingItemId))
                return "shoppingItemId 必填，請先用查詢工具取得採買項目的 id。";
            if (item.ShoppingItemVersion <= 0)
                return "shoppingItemVersion 必須是大於 0 的整數，請使用查詢結果中的 version。";
            if (!ids.Add(item.ShoppingItemId!))
                return $"shoppingItemId「{item.ShoppingItemId}」重複了，每個採買項目只能轉入一次。";
            if (new[] { item.Name, item.Unit, item.Category }.Any(text => text?.Contains('\0') == true))
                return "內容包含無法儲存的字元（例如 \\u0000）。";
            if (item.Quantity is { } quantity && !double.IsFinite(quantity))
                return InventoryRules.Explain("quantity");
            if (InventoryRules.Problem(Fields(item)) is { } field)
                return InventoryRules.Explain(field);
        }
        return null;
    }

    /// <summary>
    /// Converts the items inside <paramref name="transaction"/>. Throws <see cref="ShoppingConversionConflict"/> when
    /// any shopping item is missing (other households' items count as missing) or its version differs, and
    /// <see cref="HouseholdDataException"/> for invalid input; callers must then let the transaction roll back.
    /// Without <paramref name="suggestMissing"/>, omitted fields get the usual inventory defaults; with it, omitted
    /// location, category and expiry date come from <see cref="InventorySuggestions"/>, the expiry date only when the
    /// item ends up in the suggested location.
    /// </summary>
    public static async Task<JsonObject> Convert(NpgsqlTransaction transaction, Guid householdId,
        IReadOnlyList<ShoppingConversionItem> items, DateTimeOffset now, bool suggestMissing,
        CancellationToken cancellationToken)
    {
        if (Problem(items) is { } problem)
            throw new HouseholdDataException(problem);

        var ids = items.Select(item => item.ShoppingItemId!).ToArray();
        var current = await Lock(transaction, householdId, ids, cancellationToken);
        var conflicts = items.Where(item => !current.TryGetValue(item.ShoppingItemId!, out var row) ||
            item.ShoppingItemVersion is { } version && version != row.Version).Select(item => item.ShoppingItemId!).ToArray();
        if (conflicts.Length > 0)
            throw new ShoppingConversionConflict(conflicts);

        var names = items.Select(item => item.Name?.Trim() ?? current[item.ShoppingItemId!].Name).ToArray();
        var suggestions = suggestMissing
            ? await InventorySuggestions.Suggest(transaction, householdId, names,
                DateOnly.FromDateTime(LineService.Taipei(now).DateTime), cancellationToken)
            : null;

        var store = new InventoryStore(transaction, householdId, cancellationToken);
        var created = new JsonArray();
        for (var index = 0; index < items.Count; index++)
        {
            var item = items[index];
            var suggestion = suggestions?[index];
            var location = item.Location ?? suggestion?.Location;
            // A suggested shelf life belongs to the suggested location (frozen chicken keeps far longer than chilled),
            // so a caller who stores the item elsewhere without giving a date gets none rather than a wrong one.
            var expiresAt = item.ExpiresAtGiven || suggestion is null || location != suggestion.Location
                ? item.ExpiresAt
                : suggestion.ExpiresAt;
            created.Add(JsonNode.Parse(await store.Add(new InventoryDraft(names[index], item.Quantity, item.Unit,
                location, item.Category ?? suggestion?.Category, expiresAt), now)));
        }

        await using var delete = Command(transaction, householdId, """
            DELETE FROM shopping_items WHERE household_id = @household AND id = ANY(@ids);
            """);
        delete.Parameters.AddWithValue("ids", ids);
        await delete.ExecuteNonQueryAsync(cancellationToken);
        return new JsonObject
        {
            ["createdInventoryItems"] = created,
            ["deletedShoppingItemIds"] = new JsonArray(ids.Select(id => (JsonNode)id).ToArray()),
        };
    }

    /// <summary>The provided inventory fields as an item for <see cref="InventoryRules.Problem"/>.</summary>
    private static JsonElement Fields(ShoppingConversionItem item)
    {
        var fields = new JsonObject { ["name"] = item.Name ?? "-" };
        foreach (var (name, value) in new (string, JsonNode?)[]
                 {
                     ("quantity", item.Quantity), ("unit", item.Unit), ("location", item.Location),
                     ("category", item.Category), ("expiresAt", item.ExpiresAt),
                 })
        {
            if (value is not null)
                fields[name] = value;
        }
        return JsonSerializer.SerializeToElement(fields);
    }

    /// <summary>Locks the household's requested shopping rows, in id order so concurrent conversions cannot deadlock.</summary>
    private static async Task<Dictionary<string, (string Name, long Version)>> Lock(NpgsqlTransaction transaction,
        Guid householdId, string[] ids, CancellationToken cancellationToken)
    {
        await using var command = Command(transaction, householdId, """
            SELECT id, name, version FROM shopping_items
            WHERE household_id = @household AND id = ANY(@ids)
            ORDER BY id
            FOR UPDATE;
            """);
        command.Parameters.AddWithValue("ids", ids);
        var rows = new Dictionary<string, (string, long)>(StringComparer.Ordinal);
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
            rows[reader.GetString(0)] = (reader.GetString(1), reader.GetInt64(2));
        return rows;
    }

    private static NpgsqlCommand Command(NpgsqlTransaction transaction, Guid householdId, string sql)
    {
        var command = new NpgsqlCommand(sql, transaction.Connection, transaction);
        command.Parameters.AddWithValue("household", householdId);
        return command;
    }
}
