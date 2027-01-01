using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Npgsql;

namespace FreshDays;

/// <summary>
/// Inventory of one household inside a transaction. Every write stamps the item and the household with
/// <paramref name="now"/>, the time of the request.
/// </summary>
internal sealed class InventoryStore(NpgsqlTransaction transaction, Guid householdId, DateTimeOffset now,
    CancellationToken cancellationToken)
{
    /// <summary>
    /// An item as the API returns it. The internal <c>batchSave</c> record (see <see cref="InventoryBatch"/>) is never
    /// returned, and <see cref="Create"/> and <see cref="Update"/> never accept it from input.
    /// </summary>
    internal const string ItemJson = """
        (extra - 'batchSave') || jsonb_build_object('id', id, 'name', name, 'version', version) ||
        CASE WHEN expires_at IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('expiresAt', expires_at) END
        """;

    public Task<string> Read() => List(new InventoryFilter(IncludeConsumed: true));

    /// <summary>
    /// Lists items as a JSON array. Category and query match case-insensitively. Filters see the same defaults as the
    /// household app: a missing or unknown location counts as fridge, and a missing category as other.
    /// </summary>
    public async Task<string> List(InventoryFilter filter)
    {
        if (filter.Location is not null && !InventoryRules.Locations.Contains(filter.Location))
            throw new HouseholdDataException("storageLocation 必須是 fridge、freezer 或 pantry。");

        await using var command = Command($"""
            SELECT COALESCE(jsonb_agg({ItemJson} ORDER BY position, extra->>'createdAt' DESC NULLS LAST, id),
                            '[]'::jsonb)::text
            FROM inventory_items
            WHERE household_id = @household
              AND (@consumed OR extra->>'status' IS DISTINCT FROM 'consumed')
              AND (@location::text IS NULL OR
                   CASE WHEN extra->>'location' IN ('freezer', 'pantry') THEN extra->>'location' ELSE 'fridge' END = @location)
              AND (@category::text IS NULL OR
                   lower(CASE WHEN jsonb_typeof(extra->'category') = 'string' THEN extra->>'category' ELSE 'other' END) =
                   lower(@category))
              AND (@query::text IS NULL OR strpos(lower(name), lower(@query)) > 0);
            """);
        command.Parameters.AddWithValue("consumed", filter.IncludeConsumed);
        command.Parameters.AddWithValue("location", (object?)filter.Location ?? DBNull.Value);
        command.Parameters.AddWithValue("category", (object?)filter.Category ?? DBNull.Value);
        command.Parameters.AddWithValue("query", (object?)filter.Query ?? DBNull.Value);
        return (string)(await command.ExecuteScalarAsync(cancellationToken))!;
    }

    /// <summary>Returns why an item cannot be stored, or null when it satisfies the shared inventory rules.</summary>
    public async Task<string?> Problem(JsonElement item) =>
        !await ValidJson(item) ? "內容包含無法儲存的字元（例如 \\u0000）。"
        : InventoryRules.Problem(item) is { } field ? InventoryRules.Explain(field) : null;

    private async Task<bool> ValidJson(JsonElement item)
    {
        await using var command = new NpgsqlCommand("SELECT pg_input_is_valid(@item, 'jsonb')", transaction.Connection, transaction);
        command.Parameters.AddWithValue("item", item.GetRawText());
        return (bool)(await command.ExecuteScalarAsync(cancellationToken))!;
    }

    public async Task<string> Create(JsonElement item)
    {
        await using var command = Command($"""
            WITH input AS (SELECT @item::jsonb AS data)
            INSERT INTO inventory_items (household_id, id, name, position, expires_at, extra, created_at, updated_at)
            SELECT @household, @id, data->>'name', -1, data->'expiresAt',
                   data - 'id' - 'name' - 'expiresAt' - 'version' - 'batchSave', @now, @now
            FROM input
            RETURNING ({ItemJson})::text;
            """);
        command.Parameters.AddWithValue("id", Guid.NewGuid().ToString());
        command.Parameters.AddWithValue("item", item.GetRawText());
        command.Parameters.AddWithValue("now", now);
        var created = (string)(await command.ExecuteScalarAsync(cancellationToken))!;
        await Touch();
        return created;
    }

    public async Task<string?> Update(string id, long version, JsonElement item)
    {
        await using var command = Command($"""
            WITH input AS (SELECT @item::jsonb AS data)
            UPDATE inventory_items
            SET name = data->>'name',
                expires_at = COALESCE(data->'expiresAt', expires_at),
                extra = extra || (data - 'id' - 'name' - 'expiresAt' - 'version' - 'batchSave'),
                version = version + 1,
                updated_at = @now
            FROM input
            WHERE household_id = @household AND id = @id AND version = @version
            RETURNING ({ItemJson})::text;
            """);
        command.Parameters.AddWithValue("id", id);
        command.Parameters.AddWithValue("version", version);
        command.Parameters.AddWithValue("item", item.GetRawText());
        command.Parameters.AddWithValue("now", now);
        var updated = (string?)await command.ExecuteScalarAsync(cancellationToken);
        if (updated is not null)
            await Touch();
        return updated;
    }

    public async Task<bool> Delete(string id, long version)
    {
        await using var command = Command("""
            DELETE FROM inventory_items WHERE household_id = @household AND id = @id AND version = @version;
            """);
        command.Parameters.AddWithValue("id", id);
        command.Parameters.AddWithValue("version", version);
        if (await command.ExecuteNonQueryAsync(cancellationToken) != 1)
            return false;

        await Touch();
        return true;
    }

    private Task Touch() => HouseholdAccess.Touch(transaction, householdId, now, cancellationToken);

    /// <summary>Lists active items expiring on or before <paramref name="today"/> plus <paramref name="days"/>.</summary>
    public async Task<string> Expiring(DateOnly today, int days)
    {
        if (days is < 0 or > InventoryRules.MaxExpiryWindow)
            throw new HouseholdDataException($"days 必須介於 0 到 {InventoryRules.MaxExpiryWindow} 之間。");

        using var document = JsonDocument.Parse(await List(new InventoryFilter()));
        var items = document.RootElement.EnumerateArray().ToDictionary(item => item.GetProperty("id").GetString()!);
        var due = Expiry.Due(items.Values.Select(item => new FoodItem(item.GetProperty("id").GetString()!,
            item.GetProperty("name").GetString()!, ExpiryDate(item), null)), today, days);
        return new JsonArray(due.Select(food =>
        {
            var left = DateOnly.ParseExact(food.ExpiresAt!, "yyyy-MM-dd").DayNumber - today.DayNumber;
            var item = JsonNode.Parse(items[food.Id].GetRawText())!;
            item["expiryStatus"] = left < 0 ? "expired" : left == 0 ? "today" : "upcoming";
            item["daysUntilExpiry"] = left;
            return item;
        }).ToArray()).ToJsonString();
    }

    /// <summary>Suggests storage defaults for each name, in input order; see <see cref="InventorySuggestions"/>.</summary>
    public Task<IReadOnlyList<InventorySuggestion>> Suggest(IReadOnlyList<string> names, DateOnly baseDate) =>
        InventorySuggestions.Suggest(transaction, householdId, names, baseDate, cancellationToken);

    /// <summary>Adds an item, applying the same defaults as the household app.</summary>
    public async Task<string> Add(InventoryDraft draft)
    {
        var item = new JsonObject
        {
            ["name"] = draft.Name?.Trim(),
            ["quantity"] = draft.Quantity ?? 1,
            ["unit"] = draft.Unit ?? "份",
            ["location"] = draft.Location ?? "fridge",
            ["category"] = draft.Category ?? "other",
            ["status"] = "active",
            ["createdAt"] = now.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture),
        };
        Set(item, "expiresAt", draft.ExpiresAt);
        return Bounded(await Create(await Checked(item)));
    }

    /// <summary>Changes only the provided fields. An empty <c>ExpiresAt</c> clears the expiry date.</summary>
    public async Task<string> Change(string id, long version, InventoryDraft changes)
    {
        HouseholdAccess.RequireId(id);
        if (version <= 0)
            throw new HouseholdDataException("version 必須是大於 0 的整數，請使用查詢結果中的 version。");

        var current = await Find(id, version);
        var item = new JsonObject { ["name"] = changes.Name?.Trim() ?? (string?)current["name"] };
        Set(item, "quantity", changes.Quantity);
        Set(item, "unit", changes.Unit);
        Set(item, "location", changes.Location);
        Set(item, "category", changes.Category);
        if (changes.ExpiresAt is { } date)
            item["expiresAt"] = date.Length == 0 ? null : date;
        return Bounded((await Update(id, version, await Checked(item)))!);
    }

    /// <summary>Marks an item used up, or reduces its quantity and marks it used up when nothing is left.</summary>
    public async Task<string> Consume(string id, double? quantity, long? expectedVersion)
    {
        HouseholdAccess.RequireId(id);
        if (quantity <= 0)
            throw new HouseholdDataException(InventoryRules.Explain("quantity"));

        var current = await Find(id, expectedVersion);
        // Phase one stored any JSON value for status; like the household app, only the string "consumed" counts as used up.
        if (current["status"] is JsonValue status && status.TryGetValue<string>(out var text) && text == "consumed")
            throw new HouseholdDataException($"食材「{current["name"]}」已用完。");

        var left = quantity is { } used ? await Remaining(id, used) : 0;
        var item = new JsonObject { ["name"] = (string?)current["name"] };
        if (left > 0)
            item["quantity"] = left;
        else
            item["status"] = "consumed";
        return Bounded((await Update(id, current["version"]!.GetValue<long>(), await Checked(item)))!);
    }

    /// <summary>
    /// Subtracts in exact decimal arithmetic so the result is not skewed by binary floating point (0.3 - 0.1 is 0.2),
    /// then returns the nearest double. Like the household app, a missing or non-positive quantity counts as 1.
    /// </summary>
    private async Task<double> Remaining(string id, double used)
    {
        await using var command = Command("""
            SELECT (CASE WHEN jsonb_typeof(extra->'quantity') = 'number' AND (extra->'quantity')::numeric > 0
                         THEN (extra->'quantity')::numeric ELSE 1 END - @used::numeric)::text
            FROM inventory_items WHERE household_id = @household AND id = @id;
            """);
        command.Parameters.AddWithValue("id", id);
        command.Parameters.AddWithValue("used", used.ToString("R", CultureInfo.InvariantCulture));
        return double.Parse((string)(await command.ExecuteScalarAsync(cancellationToken))!, CultureInfo.InvariantCulture);
    }

    private async Task<JsonObject> Find(string id, long? expectedVersion)
    {
        await using var command = Command($"""
            SELECT ({ItemJson})::text FROM inventory_items WHERE household_id = @household AND id = @id FOR UPDATE;
            """);
        command.Parameters.AddWithValue("id", id);
        return HouseholdAccess.Versioned((string?)await command.ExecuteScalarAsync(cancellationToken), id, expectedVersion, "食材");
    }

    private async Task<JsonElement> Checked(JsonObject item)
    {
        var element = JsonSerializer.SerializeToElement(item);
        return await Problem(element) is { } problem ? throw new HouseholdDataException(problem) : element;
    }

    /// <summary>
    /// Rejects an MCP write whose stored result the household app could not send back within its request limit.
    /// The check runs on the stored JSON (which PostgreSQL prints with extra spaces, so it errs on the safe side);
    /// throwing aborts the surrounding transaction, so nothing is persisted.
    /// </summary>
    private static string Bounded(string stored) =>
        Encoding.UTF8.GetByteCount(stored) > InventoryRules.MaxAgentItemBytes
            ? throw new HouseholdDataException(
                $"食材資料太大（超過 {InventoryRules.MaxAgentItemBytes:N0} 位元組），請縮短單位、分類等文字後再試。")
            : stored;

    private static void Set(JsonObject item, string field, JsonNode? value)
    {
        if (value is not null)
            item[field] = value;
    }

    private static string? ExpiryDate(JsonElement item) =>
        item.TryGetProperty("expiresAt", out var date) && date.ValueKind == JsonValueKind.String ? date.GetString() : null;

    private NpgsqlCommand Command(string sql)
    {
        var command = new NpgsqlCommand(sql, transaction.Connection, transaction);
        command.Parameters.AddWithValue("household", householdId);
        return command;
    }
}

internal sealed record InventoryFilter(string? Location = null, string? Category = null, string? Query = null,
    bool IncludeConsumed = false);

internal sealed record InventoryDraft(string? Name = null, double? Quantity = null, string? Unit = null,
    string? Location = null, string? Category = null, string? ExpiresAt = null);

/// <summary>Validation shared by the REST API and MCP tools.</summary>
internal static class InventoryRules
{
    public const int MaxExpiryWindow = 365;

    /// <summary>
    /// Largest stored item, in UTF-8 bytes of its JSON, that an MCP write may leave behind. The household app sends
    /// the whole item back when it is edited, so this stays well inside the 1 MiB REST request limit to leave room for
    /// a longer name, an expiry date and other fields the app adds.
    /// </summary>
    public const int MaxAgentItemBytes = 1_000_000;
    public static readonly string[] Locations = ["fridge", "freezer", "pantry"];

    private static readonly Dictionary<string, string> Explanations = new()
    {
        ["name"] = "name 必填，且不可超過 100 個字。",
        ["quantity"] = "quantity 必須是大於 0 的數字。",
        ["location"] = "location（storageLocation）必須是 fridge、freezer 或 pantry。",
        ["expiresAt"] = "expiresAt 必須是 yyyy-MM-dd 格式的有效日期。",
    };

    public static string Explain(string field) => Explanations.GetValueOrDefault(field, $"{field} 欄位格式不正確。");

    /// <summary>Returns the first invalid field of an inventory item object, or null when it is valid.</summary>
    public static string? Problem(JsonElement item)
    {
        if (!item.TryGetProperty("name", out var name) ||
            name.ValueKind != JsonValueKind.String ||
            string.IsNullOrWhiteSpace(name.GetString()) ||
            name.GetString()!.Length > 100)
            return "name";

        foreach (var field in item.EnumerateObject())
        {
            var value = field.Value;
            var valid = field.Name switch
            {
                "quantity" => value.ValueKind == JsonValueKind.Number &&
                    value.GetDouble() is > 0 and <= double.MaxValue,
                "unit" or "category" or "createdAt" => value.ValueKind == JsonValueKind.String,
                "location" => value.ValueKind == JsonValueKind.String &&
                    value.GetString() is "fridge" or "freezer" or "pantry",
                "status" => value.ValueKind == JsonValueKind.String &&
                    value.GetString() is "active" or "consumed",
                _ => true,
            };
            if (!valid)
                return field.Name;
        }

        if (item.TryGetProperty("expiresAt", out var date) && date.ValueKind != JsonValueKind.Null &&
            (date.ValueKind != JsonValueKind.String || !DateOnly.TryParseExact(date.GetString(), "yyyy-MM-dd", out _)))
            return "expiresAt";

        return null;
    }
}
