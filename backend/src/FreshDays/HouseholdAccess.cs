using System.Text.Json.Nodes;
using Npgsql;

namespace FreshDays;

/// <summary>The member acting on a household: a signed-in session user, or the user and household bound to an MCP token.</summary>
internal sealed record HouseholdActor(Guid HouseholdId, Guid UserId);

/// <summary>A rule violation that callers outside the REST API (MCP tools, future LINE assistant) report to their user.</summary>
internal class HouseholdDataException(string message) : Exception(message);

/// <summary>Shared entry point for household-scoped work used by the REST API, MCP tools and LINE.</summary>
internal static class HouseholdAccess
{
    /// <summary>
    /// Runs <paramref name="work"/> in one transaction that holds the household membership lock, so membership is
    /// checked live and cannot change while the work runs. Returns <paramref name="denied"/> for non-members.
    /// </summary>
    public static async Task<T> Run<T>(NpgsqlDataSource source, HouseholdActor actor,
        Func<NpgsqlTransaction, CancellationToken, Task<T>> work, Func<T> denied, CancellationToken cancellationToken)
    {
        await using var connection = await source.OpenConnectionAsync(cancellationToken);
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
        if (!await HouseholdStore.LockMembership(transaction, actor.HouseholdId, actor.UserId, cancellationToken))
            return denied();

        var result = await work(transaction, cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return result;
    }

    /// <summary>
    /// Records that the household's inventory or shopping list changed, for the admin dashboard. The time only moves
    /// forward, so a write that took its time earlier but commits after a newer one cannot move it back.
    /// </summary>
    public static async Task Touch(NpgsqlTransaction transaction, Guid householdId, DateTimeOffset now,
        CancellationToken cancellationToken)
    {
        await using var command = new NpgsqlCommand("UPDATE households SET last_active_at = GREATEST(last_active_at, @now) WHERE id = @household",
            transaction.Connection, transaction);
        command.Parameters.AddWithValue("household", householdId);
        command.Parameters.AddWithValue("now", now);
        await command.ExecuteNonQueryAsync(cancellationToken);
    }

    public static bool ValidId(string? id) => !string.IsNullOrWhiteSpace(id) && !id.Contains('\0');

    public static void RequireId(string? id)
    {
        if (!ValidId(id))
            throw new HouseholdDataException("id 必填，請先用查詢工具取得項目的 id。");
    }

    /// <summary>Parses a locked item row, failing when it is missing or does not match the expected version.</summary>
    public static JsonObject Versioned(string? json, string id, long? expectedVersion, string noun)
    {
        var item = JsonNode.Parse(json ?? throw new HouseholdDataException($"找不到 id 為「{id}」的{noun}。"))!.AsObject();
        var version = item["version"]!.GetValue<long>();
        if (expectedVersion is { } expected && expected != version)
            throw new HouseholdDataException(
                $"版本衝突：{noun}「{item["name"]}」目前版本為 {version}，你提供的是 {expected}。請重新讀取後再試。");
        return item;
    }
}
