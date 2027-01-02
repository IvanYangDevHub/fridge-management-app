using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using Microsoft.Extensions.DependencyInjection;
using Xunit;
using static FreshDays.Tests.RecognitionTestKit;

namespace FreshDays.Tests;

public class RecognitionLimitApiTests
{
    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(20);

    public static TheoryData<string, int, string> FailedReplies => new()
    {
        // Gemini's own errors, rate limits and rejected keys never look like the user's 401 or 403.
        { "unauthorized", 401, "{}" },
        { "forbidden", 403, "{}" },
        { "rate limited", 429, "{}" },
        { "server error", 500, "{}" },
        { "unavailable", 503, "{}" },
        // Blocked or unusable replies.
        { "prompt blocked", 200, """{"promptFeedback": {"blockReason": "SAFETY"}}""" },
        { "no candidates", 200, """{"candidates": []}""" },
        { "safety stop", 200, """{"candidates": [{"finishReason": "SAFETY", "content": {"parts": [{"text": "{\"items\": []}"}]}}]}""" },
        { "no content", 200, """{"candidates": [{"finishReason": "STOP"}]}""" },
        { "no parts", 200, """{"candidates": [{"finishReason": "STOP", "content": {}}]}""" },
        { "null reply", 200, "null" },
        { "html reply", 200, "<html>quota</html>" },
        { "mistyped reply", 200, """{"candidates": 5}""" },
        { "lone surrogate", 200, """{"candidates": [{"finishReason": "STOP", "content": {"parts": [{"text": "\ud800"}]}}]}""" },
        // Text that is not the requested JSON.
        { "null part", 200, """{"candidates": [{"finishReason": "STOP", "content": {"parts": [null]}}]}""" },
        { "no text", 200, """{"candidates": [{"finishReason": "STOP", "content": {"parts": [{}]}}]}""" },
        { "prose", 200, Text("雞蛋兩盒") },
        { "array", 200, Text("[]") },
        { "no items", 200, Text("{}") },
        { "items not a list", 200, Text("""{"items": {}}""") },
        { "item not an object", 200, Text("""{"items": [1]}""") },
        { "too many items", 200, Text($$"""{"items": [{{string.Join(",", Enumerable.Repeat("""{"name": "蛋"}""", 201))}}]}""") },
        { "name too long", 200, Text($$"""{"items": [{"name": "{{new string('蛋', 501)}}"}]}""") },
        // 251 emoji are 502 UTF-16 code units, the unit InventoryRules counts in.
        { "emoji name too long", 200, Text($$"""{"items": [{"name": "{{string.Concat(Enumerable.Repeat("🥚", 251))}}"}]}""") },
    };

    [Theory]
    [MemberData(nameof(FailedReplies))]
    public async Task GeminiFailuresBecomeAiFailedAndStillCount(string failure, int status, string reply)
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        kit.Gemini.Enqueue(new HttpResponseMessage((HttpStatusCode)status) { Content = new StringContent(reply) });

        using var response = await Photo(browser, household);

        await AssertError(response, HttpStatusCode.BadGateway, "ai_failed");
        var text = await response.Content.ReadAsStringAsync();
        Assert.DoesNotContain("SAFETY", text);
        Assert.DoesNotContain("quota</html>", text);
        Assert.Single(kit.Gemini.Requests);
        AssertQuota((await Body(await Status(browser, household))).GetProperty("quota"), 1, "2026-12-22T00:00:00+08:00");
        Assert.NotNull(failure);
    }

    [Theory]
    [InlineData(HttpStatusCode.Found)]
    [InlineData(HttpStatusCode.TemporaryRedirect)]
    [InlineData(HttpStatusCode.PermanentRedirect)]
    public async Task GeminiRedirectsAreNotFollowedAndBecomeAiFailed(HttpStatusCode status)
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        var redirect = new HttpResponseMessage(status) { Content = new StringContent("") };
        redirect.Headers.Location = new Uri("https://attacker.example/steal");
        kit.Gemini.Enqueue(redirect);

        using var response = await Photo(browser, household);

        await AssertError(response, HttpStatusCode.BadGateway, "ai_failed");
        Assert.Equal("generativelanguage.googleapis.com", Assert.Single(kit.Gemini.Requests).Uri.Host);
        AssertQuota((await Body(await Status(browser, household))).GetProperty("quota"), 1, "2026-12-22T00:00:00+08:00");
    }

    [Fact]
    public async Task TheRealGeminiHandlerNeverFollowsRedirects()
    {
        // The other tests swap in a fake handler; this checks the one production builds.
        await using var harness = await McpTestHarness.Create();
        var factory = harness.Factory.Services.GetRequiredService<IHttpMessageHandlerFactory>();

        var handler = factory.CreateHandler("Gemini");
        while (handler is DelegatingHandler delegating)
            handler = delegating.InnerHandler!;

        Assert.False(Assert.IsType<HttpClientHandler>(handler).AllowAutoRedirect);
    }

    [Fact]
    public async Task ANetworkFailureBecomesAiFailedWithoutARetry()
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        kit.Gemini.Enqueue(_ => throw new HttpRequestException("connection reset"));

        using var response = await Photo(browser, household);

        await AssertError(response, HttpStatusCode.BadGateway, "ai_failed");
        Assert.Single(kit.Gemini.Requests);
        AssertQuota((await Body(await Status(browser, household))).GetProperty("quota"), 1, "2026-12-22T00:00:00+08:00");
    }

    [Fact]
    public async Task GeminiIsGivenThirtySecondsThenTheRecognitionTimesOut()
    {
        var clock = new TimeoutClock();
        await using var kit = await Create(clock: clock);
        clock.Time = kit.Clock;
        var (browser, household) = await kit.Owner();
        var gate = kit.Gemini.Hold();

        var pending = Photo(browser, household);
        await gate.Entered.WaitAsync(Patience);
        (await clock.Armed.Task.WaitAsync(Patience))();
        using var response = await pending.WaitAsync(Patience);

        await AssertError(response, HttpStatusCode.GatewayTimeout, "ai_timeout");
        Assert.Single(kit.Gemini.Requests);
        AssertQuota((await Body(await Status(browser, household))).GetProperty("quota"), 1, "2026-12-22T00:00:00+08:00");
        // The household can try again once the timed-out request is over.
        using var retry = await Photo(browser, household);
        Assert.Equal(HttpStatusCode.OK, retry.StatusCode);
    }

    [Fact]
    public async Task ARecognitionTheUserCancelsStillCountsAndFreesItsSlot()
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        var gate = kit.Gemini.Hold();
        using var cancel = new CancellationTokenSource();

        var pending = Photo(browser, household, cancel.Token);
        await gate.Entered.WaitAsync(Patience);
        await cancel.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => pending);

        // The server notices the cancellation on its own time; the slot is freed once it does.
        HttpResponseMessage retry;
        var deadline = DateTime.UtcNow + Patience;
        while ((retry = await Photo(browser, household)).StatusCode == HttpStatusCode.TooManyRequests && DateTime.UtcNow < deadline)
            await Task.Delay(50);
        Assert.Equal(HttpStatusCode.OK, retry.StatusCode);
        AssertQuota((await Body(retry)).GetProperty("quota"), 2, "2026-12-22T00:00:00+08:00");
    }

    [Fact]
    public async Task TheServerRunsTwoRecognitionsAtOnceAndEachHouseholdOne()
    {
        await using var kit = await Create();
        var (first, firstHousehold) = await kit.Owner("first");
        var (second, secondHousehold) = await kit.Owner("second");
        var (third, thirdHousehold) = await kit.Owner("third");
        var firstGate = kit.Gemini.Hold(() => Items(new { name = "雞蛋", quantity = 1, unit = "盒" }));
        var firstCall = Photo(first, firstHousehold);
        await firstGate.Entered.WaitAsync(Patience);
        var secondGate = kit.Gemini.Hold();
        var secondCall = Voice(second, secondHousehold);
        await secondGate.Entered.WaitAsync(Patience);

        using var sameHousehold = await Voice(first, firstHousehold);
        using var serverFull = await Photo(third, thirdHousehold);

        await AssertError(sameHousehold, HttpStatusCode.TooManyRequests, "recognition_in_progress");
        await AssertError(serverFull, HttpStatusCode.ServiceUnavailable, "recognition_busy");
        Assert.Equal(2, kit.Gemini.Requests.Count);
        firstGate.Open();
        secondGate.Open();
        using var firstResult = await firstCall.WaitAsync(Patience);
        using var secondResult = await secondCall.WaitAsync(Patience);
        Assert.Equal(HttpStatusCode.OK, firstResult.StatusCode);
        Assert.Equal(HttpStatusCode.OK, secondResult.StatusCode);
        // Rejected requests are not counted.
        AssertQuota((await Body(firstResult)).GetProperty("quota"), 1, "2026-12-22T00:00:00+08:00");
        AssertQuota((await Body(await Status(third, thirdHousehold))).GetProperty("quota"), 0, "2026-12-22T00:00:00+08:00");
        using var later = await Photo(third, thirdHousehold);
        Assert.Equal(HttpStatusCode.OK, later.StatusCode);
    }

    [Fact]
    public async Task EachHouseholdGetsThirtyRecognitionsATaipeiDay()
    {
        await using var kit = await Create();
        var (owner, household) = await kit.Owner();
        using var member = await kit.Browser("member");
        await McpTestHarness.Join(owner, member, household, "member@gmail.com");
        var (neighbour, neighbourHousehold) = await kit.Owner("neighbour");
        for (var used = 1; used < 30; used++)
        {
            // Photos and recordings by any member share the household's quota.
            using var response = used % 2 == 0 ? await Photo(owner, household) : await Voice(member, household);
            AssertQuota((await Body(response)).GetProperty("quota"), used, "2026-12-22T00:00:00+08:00");
        }

        // The 30th goes through while a concurrent request from the household is turned away.
        var gate = kit.Gemini.Hold();
        var thirtieth = Photo(owner, household);
        await gate.Entered.WaitAsync(Patience);
        using var concurrent = await Photo(member, household);
        await AssertError(concurrent, HttpStatusCode.TooManyRequests, "recognition_in_progress");
        gate.Open();
        using var last = await thirtieth.WaitAsync(Patience);
        Assert.Equal(HttpStatusCode.OK, last.StatusCode);
        AssertQuota((await Body(last)).GetProperty("quota"), 30, "2026-12-22T00:00:00+08:00");

        using var over = await Voice(member, household);
        await AssertError(over, HttpStatusCode.TooManyRequests, "daily_limit_reached");
        AssertQuota((await Body(over)).GetProperty("quota"), 30, "2026-12-22T00:00:00+08:00");
        Assert.Equal(30, kit.Gemini.Requests.Count);
        // Other households keep their own quota; QR suggestions never count.
        using var neighbours = await Photo(neighbour, neighbourHousehold);
        AssertQuota((await Body(neighbours)).GetProperty("quota"), 1, "2026-12-22T00:00:00+08:00");
        using var qr = await Qr(owner, household, new { items = new[] { new { name = "蛋", quantity = 1, unit = "盒" } } });
        AssertQuota((await Body(qr)).GetProperty("quota"), 30, "2026-12-22T00:00:00+08:00");

        // 23:59:59 in Taipei is still the same day; midnight in Taipei (16:00 UTC) starts a new one.
        kit.Clock.Now = new DateTimeOffset(2026, 12, 21, 15, 59, 59, TimeSpan.Zero);
        await AssertError(await Photo(owner, household), HttpStatusCode.TooManyRequests, "daily_limit_reached");
        kit.Clock.Now = new DateTimeOffset(2026, 12, 21, 16, 0, 0, TimeSpan.Zero);
        AssertQuota((await Body(await Status(owner, household))).GetProperty("quota"), 0, "2026-12-23T00:00:00+08:00");
        using var nextDay = await Photo(owner, household);
        Assert.Equal(HttpStatusCode.OK, nextDay.StatusCode);
        AssertQuota((await Body(nextDay)).GetProperty("quota"), 1, "2026-12-23T00:00:00+08:00");
        AssertQuota((await Body(await Status(neighbour, neighbourHousehold))).GetProperty("quota"), 0, "2026-12-23T00:00:00+08:00");
    }

    [Fact]
    public async Task AMemberRemovedDuringRecognitionGetsNoResult()
    {
        await using var kit = await Create();
        var (owner, household) = await kit.Owner();
        using var member = await kit.Browser("member");
        await McpTestHarness.Join(owner, member, household, "member@gmail.com");
        var memberId = await McpTestHarness.UserId(member);
        var gate = kit.Gemini.Hold(() => Items(new { name = "秘密雞蛋", quantity = 1, unit = "盒" }));

        var pending = Photo(member, household);
        await gate.Entered.WaitAsync(Patience);
        // Gemini runs without a transaction or lock, so the owner can remove the member meanwhile.
        using var removed = await owner.DeleteAsync($"/api/households/{household}/members/{memberId}").WaitAsync(Patience);
        Assert.Equal(HttpStatusCode.NoContent, removed.StatusCode);
        gate.Open();
        using var response = await pending.WaitAsync(Patience);

        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
        Assert.DoesNotContain("秘密雞蛋", await response.Content.ReadAsStringAsync());
        AssertQuota((await Body(await Status(owner, household))).GetProperty("quota"), 1, "2026-12-22T00:00:00+08:00");
    }

    [Theory]
    [InlineData("error")]
    [InlineData("timeout")]
    [InlineData("invalid")]
    public async Task AMemberRemovedWhileGeminiFailsGetsForbiddenButIsStillCounted(string failure)
    {
        var clock = new TimeoutClock();
        await using var kit = await Create(clock: clock);
        clock.Time = kit.Clock;
        var (owner, household) = await kit.Owner();
        using var member = await kit.Browser("member");
        await McpTestHarness.Join(owner, member, household, "member@gmail.com");
        var memberId = await McpTestHarness.UserId(member);
        var gate = kit.Gemini.Hold(failure == "error"
            ? () => new HttpResponseMessage(HttpStatusCode.InternalServerError)
            : () => Reply("not json"));

        var pending = Photo(member, household);
        await gate.Entered.WaitAsync(Patience);
        using var removed = await owner.DeleteAsync($"/api/households/{household}/members/{memberId}").WaitAsync(Patience);
        Assert.Equal(HttpStatusCode.NoContent, removed.StatusCode);
        if (failure == "timeout")
            (await clock.Armed.Task.WaitAsync(Patience))();
        else
            gate.Open();
        using var response = await pending.WaitAsync(Patience);

        // A member would get 502 ai_failed or 504 ai_timeout; once removed, the permission error wins.
        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
        Assert.DoesNotContain("ai_", await response.Content.ReadAsStringAsync());
        Assert.Single(kit.Gemini.Requests);
        AssertQuota((await Body(await Status(owner, household))).GetProperty("quota"), 1, "2026-12-22T00:00:00+08:00");
    }

    [Fact]
    public void CountingIsAtomicUnderConcurrency()
    {
        var limits = new FreshDays.RecognitionLimits(new McpTestHarness.ManualTime(McpTestHarness.Start));
        var households = Enumerable.Range(0, 4).Select(_ => Guid.NewGuid()).ToArray();
        var started = new ConcurrentBag<Guid>();
        var running = 0;
        var most = 0;

        // Four workers per household keep trying until the household's quota is gone.
        Parallel.For(0, 16, new ParallelOptions { MaxDegreeOfParallelism = 16 }, worker =>
        {
            var household = households[worker % households.Length];
            for (var start = limits.Start(household).Start; start != FreshDays.RecognitionStart.DailyLimitReached;
                 start = limits.Start(household).Start)
            {
                if (start != FreshDays.RecognitionStart.Started)
                    continue;

                started.Add(household);
                InterlockedMax(ref most, Interlocked.Increment(ref running));
                Thread.SpinWait(1_000);
                Interlocked.Decrement(ref running);
                limits.Finish(household);
            }
        });

        Assert.All(households, household => Assert.Equal(30, started.Count(id => id == household)));
        Assert.InRange(most, 1, FreshDays.RecognitionLimits.ServerConcurrency);
        Assert.All(households, household => Assert.Equal(0, limits.Quota(household).Remaining));
    }

    private static void InterlockedMax(ref int target, int value)
    {
        for (var current = Volatile.Read(ref target); value > current; current = Volatile.Read(ref target))
            if (Interlocked.CompareExchange(ref target, value, current) == current)
                return;
    }

    /// <summary>A Gemini reply body whose single text part is <paramref name="text"/>.</summary>
    private static string Text(string text) => JsonContent.Create(new
    {
        candidates = new[] { new { finishReason = "STOP", content = new { parts = new[] { new { text } } } } },
    }).ReadAsStringAsync().GetAwaiter().GetResult();

    /// <summary>
    /// The test clock, except that the recognition's 30-second timer is handed to the test (through
    /// <see cref="Armed"/>) instead of running; firing it is the 30 seconds running out. Other timers run normally.
    /// </summary>
    private sealed class TimeoutClock : TimeProvider
    {
        public McpTestHarness.ManualTime Time { get; set; } = new(McpTestHarness.Start);
        public TaskCompletionSource<Action> Armed { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public override DateTimeOffset GetUtcNow() => Time.Now;

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            if (dueTime != TimeSpan.FromSeconds(30))
                return base.CreateTimer(callback, state, dueTime, period);

            Armed.TrySetResult(() => callback(state));
            return new IdleTimer();
        }

        private sealed class IdleTimer : ITimer
        {
            public bool Change(TimeSpan dueTime, TimeSpan period) => true;
            public void Dispose() { }
            public ValueTask DisposeAsync() => ValueTask.CompletedTask;
        }
    }
}
