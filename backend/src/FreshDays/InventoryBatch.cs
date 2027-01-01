using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Npgsql;

namespace FreshDays;

/// <summary>One item to save, exactly as the user confirmed it; <c>ExpiresAt</c> null means no expiry date.</summary>
internal sealed record BatchItem(string Name, double Quantity, string Unit, string Location, string Category,
    string? ExpiresAt);

/// <summary>A batch item failed validation; <see cref="Index"/> is its 0-based position. Nothing was written.</summary>
internal sealed class BatchItemException(int index) : Exception($"Batch item {index} is invalid.")
{
    public int Index { get; } = index;
}

/// <summary>The outcome of <see cref="InventoryBatch.Save"/>.</summary>
internal enum BatchSaveResult { Created, Replayed, Conflict }

/// <summary>
/// Saves confirmed recognition results as new inventory items in one all-or-nothing transaction, through the same
/// <see cref="InventoryStore.Add"/> as single items. A request is recorded in each new row's existing <c>extra</c>
/// JSON as <c>batchSave</c> (request id, position and content hash), so a retry with the same request id is answered
/// from the rows still there instead of saving again. Batches of one household are serialized with a transaction-level
/// advisory lock, so concurrent retries save once.
/// </summary>
internal static class InventoryBatch
{
    public const int MaxItems = 50;

    /// <summary>
    /// Reads and validates one item with every field present and correctly typed, or returns null. The trimmed name
    /// must be 1 to 100 UTF-16 code units, counted like the inventory rules; other rules are <see cref="InventoryStore.Add"/>'s.
    /// </summary>
    public static BatchItem? Read(JsonElement item)
    {
        if (item.ValueKind != JsonValueKind.Object ||
            RecognizedItems.String(item, "name")?.Trim() is not { Length: > 0 } name || name.Length > RecognizedItems.MaxNameLength ||
            !item.TryGetProperty("quantity", out var quantity) || quantity.ValueKind != JsonValueKind.Number ||
            !double.IsFinite(quantity.GetDouble()) ||
            RecognizedItems.String(item, "unit") is not { } unit || RecognizedItems.String(item, "location") is not { } location ||
            RecognizedItems.String(item, "category") is not { } category ||
            !item.TryGetProperty("expiresAt", out var expiresAt) ||
            (expiresAt.ValueKind != JsonValueKind.Null && RecognizedItems.String(item, "expiresAt") is null))
            return null;

        return new BatchItem(name, quantity.GetDouble(), unit, location, category,
            RecognizedItems.String(item, "expiresAt"));
    }

    /// <summary>
    /// Saves <paramref name="items"/> inside <paramref name="transaction"/>, or returns the items a previous request with
    /// the same id and content created (those not deleted since). Throws <see cref="BatchItemException"/> for an item
    /// the inventory rules reject; the caller must then let the transaction roll back.
    /// </summary>
    public static async Task<(BatchSaveResult Result, JsonArray Items)> Save(NpgsqlTransaction transaction,
        Guid householdId, Guid requestId, IReadOnlyList<BatchItem> items, DateTimeOffset now,
        CancellationToken cancellationToken)
    {
        var id = requestId.ToString("D");
        var hash = Hash(items);
        await using (var command = Command(transaction, householdId,
                         "SELECT pg_advisory_xact_lock(hashtextextended('freshdays:inventory-batch:' || @household::text, 0))"))
            await command.ExecuteNonQueryAsync(cancellationToken);

        var saved = await Saved(transaction, householdId, id, cancellationToken);
        if (saved.Count > 0)
            return saved.All(row => row.Hash == hash)
                ? (BatchSaveResult.Replayed, new JsonArray(saved.Select(row => JsonNode.Parse(row.Item)).ToArray()))
                : (BatchSaveResult.Conflict, []);

        var store = new InventoryStore(transaction, householdId, now, cancellationToken);
        var created = new JsonArray();
        for (var index = 0; index < items.Count; index++)
        {
            var item = items[index];
            string stored;
            try
            {
                stored = await store.Add(new InventoryDraft(item.Name, item.Quantity, item.Unit, item.Location,
                    item.Category, item.ExpiresAt));
            }
            catch (HouseholdDataException)
            {
                throw new BatchItemException(index);
            }

            var node = JsonNode.Parse(stored)!;
            await using var record = Command(transaction, householdId, """
                UPDATE inventory_items
                SET extra = extra || jsonb_build_object('batchSave',
                    jsonb_build_object('requestId', @request, 'index', @index, 'hash', @hash))
                WHERE household_id = @household AND id = @id;
                """);
            record.Parameters.AddWithValue("request", id);
            record.Parameters.AddWithValue("index", index);
            record.Parameters.AddWithValue("hash", hash);
            record.Parameters.AddWithValue("id", (string)node["id"]!);
            await record.ExecuteNonQueryAsync(cancellationToken);
            created.Add(node);
        }
        return (BatchSaveResult.Created, created);
    }

    /// <summary>The rows a request created, in request order, without the internal <c>batchSave</c> record.</summary>
    private static async Task<List<(string Hash, string Item)>> Saved(NpgsqlTransaction transaction, Guid householdId,
        string requestId, CancellationToken cancellationToken)
    {
        await using var command = Command(transaction, householdId, $"""
            SELECT extra->'batchSave'->>'hash', ({InventoryStore.ItemJson})::text
            FROM inventory_items
            WHERE household_id = @household AND extra->'batchSave'->>'requestId' = @request
            ORDER BY (extra->'batchSave'->>'index')::int;
            """);
        command.Parameters.AddWithValue("request", requestId);
        var rows = new List<(string, string)>();
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
            rows.Add((reader.GetString(0), reader.GetString(1)));
        return rows;
    }

    /// <summary>SHA-256 of the items' saved values in order, as lowercase hex.</summary>
    private static string Hash(IReadOnlyList<BatchItem> items) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(items))));

    private static NpgsqlCommand Command(NpgsqlTransaction transaction, Guid householdId, string sql)
    {
        var command = new NpgsqlCommand(sql, transaction.Connection, transaction);
        command.Parameters.AddWithValue("household", householdId);
        return command;
    }
}
