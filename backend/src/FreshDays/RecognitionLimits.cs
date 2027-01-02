using System.Globalization;

namespace FreshDays;

/// <summary>A household's AI recognitions today, as the API reports them.</summary>
internal sealed record RecognitionQuota(int Limit, int Used, int Remaining, string ResetsAt);

internal enum RecognitionStart { Started, InProgress, Busy, DailyLimitReached }

/// <summary>
/// In-memory limits on AI recognition for this single server process: at most <see cref="DailyLimit"/> recognitions
/// per household per Taipei day, <see cref="ServerConcurrency"/> in flight on the server and one per household.
/// Every check and its update happen under one lock, so concurrent requests can never exceed a limit. Counts of
/// earlier days are dropped when the Taipei date changes; a restart resets them (a known, accepted limitation).
/// </summary>
internal sealed class RecognitionLimits(TimeProvider clock)
{
    public const int DailyLimit = 30;
    public const int ServerConcurrency = 2;

    private readonly Lock gate = new();
    private readonly Dictionary<Guid, int> used = [];
    private readonly HashSet<Guid> running = [];
    private DateOnly day;

    public RecognitionQuota Quota(Guid householdId)
    {
        lock (gate)
            return Current(householdId);
    }

    /// <summary>
    /// Takes a server and household slot and counts one recognition, or returns why it cannot start; on
    /// <see cref="RecognitionStart.Started"/> the caller must call <see cref="Finish"/>.
    /// </summary>
    public (RecognitionStart Start, RecognitionQuota Quota) Start(Guid householdId)
    {
        lock (gate)
        {
            var quota = Current(householdId);
            var start = running.Contains(householdId) ? RecognitionStart.InProgress
                : running.Count >= ServerConcurrency ? RecognitionStart.Busy
                : quota.Remaining == 0 ? RecognitionStart.DailyLimitReached
                : RecognitionStart.Started;
            if (start != RecognitionStart.Started)
                return (start, quota);

            running.Add(householdId);
            used[householdId] = quota.Used + 1;
            return (start, Current(householdId));
        }
    }

    public void Finish(Guid householdId)
    {
        lock (gate)
            running.Remove(householdId);
    }

    /// <summary>Today's quota; must be called under <see cref="gate"/>.</summary>
    private RecognitionQuota Current(Guid householdId)
    {
        var today = InventorySuggestions.Today(clock);
        if (today != day)
        {
            used.Clear();
            day = today;
        }

        var count = used.GetValueOrDefault(householdId);
        var resetsAt = today.AddDays(1).ToString("yyyy-MM-dd'T00:00:00+08:00'", CultureInfo.InvariantCulture);
        return new RecognitionQuota(DailyLimit, count, DailyLimit - count, resetsAt);
    }
}
