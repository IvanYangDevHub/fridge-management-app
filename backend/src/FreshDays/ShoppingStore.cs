using Npgsql;

namespace FreshDays;

internal static class ShoppingStore
{
    // Phase one accepted any JSON value for completed. Preserve the old checkbox behavior.
    private const string ItemJson = """
        extra || jsonb_build_object('id', id, 'name', name,
            'completed', COALESCE(completed NOT IN ('null'::jsonb, 'false'::jsonb, '0'::jsonb, '""'::jsonb), false),
            'version', version)
        """;

    public static async Task<string> Read(NpgsqlTransaction transaction, Guid householdId, CancellationToken cancellationToken)
    {
        await using var command = Command(transaction, householdId, $"""
            SELECT COALESCE(jsonb_agg({ItemJson} ORDER BY position, id), '[]'::jsonb)::text
            FROM shopping_items
            WHERE household_id = @household;
            """);
        return (string)(await command.ExecuteScalarAsync(cancellationToken))!;
    }

    public static async Task<string> Add(NpgsqlTransaction transaction, Guid householdId, string id, string name,
        bool completed, DateTimeOffset now, CancellationToken cancellationToken)
    {
        await using var command = Command(transaction, householdId, $"""
            INSERT INTO shopping_items (household_id, id, name, position, completed, created_at, updated_at)
            SELECT @household, @id, @name, COALESCE(MAX(position), 0) + 1, to_jsonb(@completed), @now, @now
            FROM shopping_items WHERE household_id = @household
            RETURNING ({ItemJson})::text;
            """);
        command.Parameters.AddWithValue("id", id);
        command.Parameters.AddWithValue("name", name);
        command.Parameters.AddWithValue("completed", completed);
        command.Parameters.AddWithValue("now", now);
        var created = (string)(await command.ExecuteScalarAsync(cancellationToken))!;
        await HouseholdAccess.Touch(transaction, householdId, now, cancellationToken);
        return created;
    }

    public static async Task<string?> Update(NpgsqlTransaction transaction, Guid householdId, string id, string name,
        bool completed, long version, DateTimeOffset now, CancellationToken cancellationToken)
    {
        await using var command = Command(transaction, householdId, $"""
            UPDATE shopping_items
            SET name = @name, completed = to_jsonb(@completed), version = version + 1, updated_at = @now
            WHERE household_id = @household AND id = @id AND version = @version
            RETURNING ({ItemJson})::text;
            """);
        command.Parameters.AddWithValue("id", id);
        command.Parameters.AddWithValue("name", name);
        command.Parameters.AddWithValue("completed", completed);
        command.Parameters.AddWithValue("version", version);
        command.Parameters.AddWithValue("now", now);
        var updated = (string?)await command.ExecuteScalarAsync(cancellationToken);
        if (updated is not null)
            await HouseholdAccess.Touch(transaction, householdId, now, cancellationToken);
        return updated;
    }

    public static async Task<bool> Delete(NpgsqlTransaction transaction, Guid householdId, string id, long version,
        DateTimeOffset now, CancellationToken cancellationToken)
    {
        await using var command = Command(transaction, householdId, """
            DELETE FROM shopping_items WHERE household_id = @household AND id = @id AND version = @version;
            """);
        command.Parameters.AddWithValue("id", id);
        command.Parameters.AddWithValue("version", version);
        if (await command.ExecuteNonQueryAsync(cancellationToken) != 1)
            return false;

        await HouseholdAccess.Touch(transaction, householdId, now, cancellationToken);
        return true;
    }

    public static bool ValidName(string? name) => !string.IsNullOrWhiteSpace(name) && name.Length <= 100 && !name.Contains('\0');

    /// <summary>Adds an unchecked item after trimming and validating its name.</summary>
    public static Task<string> Create(NpgsqlTransaction transaction, Guid householdId, string? name,
        DateTimeOffset now, CancellationToken cancellationToken)
    {
        name = name?.Trim();
        if (!ValidName(name))
            throw new HouseholdDataException("name 必填，且不可超過 100 個字。");
        return Add(transaction, householdId, Guid.NewGuid().ToString(), name!, false, now, cancellationToken);
    }

    /// <summary>Sets an item as bought or not bought; flips its state when <paramref name="completed"/> is null.</summary>
    public static async Task<string> Toggle(NpgsqlTransaction transaction, Guid householdId, string id, bool? completed,
        long? expectedVersion, DateTimeOffset now, CancellationToken cancellationToken)
    {
        HouseholdAccess.RequireId(id);
        await using var command = Command(transaction, householdId, $"""
            SELECT ({ItemJson})::text FROM shopping_items WHERE household_id = @household AND id = @id FOR UPDATE;
            """);
        command.Parameters.AddWithValue("id", id);
        var current = HouseholdAccess.Versioned((string?)await command.ExecuteScalarAsync(cancellationToken), id,
            expectedVersion, "採買項目");
        return (await Update(transaction, householdId, id, (string)current["name"]!,
            completed ?? !current["completed"]!.GetValue<bool>(), current["version"]!.GetValue<long>(), now,
            cancellationToken))!;
    }

    private static NpgsqlCommand Command(NpgsqlTransaction transaction, Guid householdId, string sql)
    {
        var command = new NpgsqlCommand(sql, transaction.Connection, transaction);
        command.Parameters.AddWithValue("household", householdId);
        return command;
    }
}
