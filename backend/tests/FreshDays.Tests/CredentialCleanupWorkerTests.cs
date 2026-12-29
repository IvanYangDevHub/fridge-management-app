using System.Collections.Concurrent;
using System.Net;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Xunit;

namespace FreshDays.Tests;

/// <summary>The background job that runs credential cleanup independently of the LINE reminder worker.</summary>
public class CredentialCleanupWorkerTests
{
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(15);
    private const string Deleted = "Credential cleanup deleted";

    [Fact]
    public async Task RunsSoonAfterStartupEvenWithTheReminderWorkerDisabledAndOnlyLogsCounts()
    {
        await using var harness = await McpTestHarness.Create();
        var token = await RevokedToken(harness);
        var logs = new CapturedLogs();

        // The test factory sets DisableWorker=true; leaving CredentialCleanup:Enabled unset means enabled.
        await using var running = Start(harness, logs, enabled: null, interval: TimeSpan.FromHours(1));

        var summary = await logs.WaitFor(message => message.StartsWith(Deleted, StringComparison.Ordinal));
        Assert.Equal("Credential cleanup deleted 0 OAuth grant families (0 authorization codes, 0 access tokens, " +
            "0 refresh tokens), 1 revoked personal MCP tokens and 0 idle OAuth clients in 1 batches; run limit reached: False.",
            summary);
        Assert.Contains("Credential cleanup scheduled: first run in 00:00:00, then every 01:00:00.", logs.Messages);
        Assert.Equal(0L, await harness.Scalar<long>("SELECT count(*) FROM mcp_api_tokens"));
        Assert.DoesNotContain(logs.Messages, message => message.Contains("fd_", StringComparison.Ordinal) ||
            message.Contains(token, StringComparison.Ordinal) || message.Contains("@gmail.com", StringComparison.Ordinal));
        Assert.Equal("true", running.Services.GetRequiredService<IConfiguration>()["DisableWorker"]);
    }

    [Fact]
    public async Task ItsOwnSettingTurnsItOff()
    {
        await using var harness = await McpTestHarness.Create();
        await RevokedToken(harness);
        var logs = new CapturedLogs();

        await using var running = Start(harness, logs, enabled: "false", interval: TimeSpan.FromMilliseconds(50));

        await logs.WaitFor(message => message == "Credential cleanup is disabled by CredentialCleanup:Enabled=false.");
        using var client = running.CreateClient();
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/health")).StatusCode);
        Assert.DoesNotContain(logs.Messages, message => message.StartsWith("Credential cleanup scheduled", StringComparison.Ordinal));
        Assert.Equal(1L, await harness.Scalar<long>("SELECT count(*) FROM mcp_api_tokens"));
    }

    [Fact]
    public async Task ItNeverRunsInPhaseOne()
    {
        await using var database = new PostgresTestDatabase();
        await database.Initialize();
        await using var phaseOne = database.CreateFactory();
        var logs = new CapturedLogs();

        await using var running = phaseOne.WithWebHostBuilder(builder => builder
            .ConfigureAppConfiguration((_, settings) => settings.AddInMemoryCollection(
                new Dictionary<string, string?>
                {
                    // Pinned so a Product__PhaseTwo environment variable (as in CI) cannot turn this host into phase two.
                    ["Product:PhaseTwo"] = "false",
                    [CredentialCleanupOptions.EnabledSetting] = "true",
                }))
            .ConfigureLogging(logs.Register)
            .ConfigureTestServices(services => services.AddSingleton(Options(TimeSpan.FromMilliseconds(50)))));
        using var client = running.CreateClient();

        await logs.WaitFor(message => message == "Credential cleanup is off: Product:PhaseTwo is not enabled.");
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/health")).StatusCode);
        Assert.DoesNotContain(logs.Messages, message => message.StartsWith("Credential cleanup scheduled", StringComparison.Ordinal));
    }

    [Fact]
    public async Task AFailedRunIsLoggedWithoutStoppingTheServiceAndTheNextRunCleansUp()
    {
        await using var harness = await McpTestHarness.Create();
        await RevokedToken(harness);
        var logs = new CapturedLogs();
        await harness.Scalar<object>("ALTER TABLE mcp_api_tokens RENAME TO mcp_api_tokens_unavailable");

        await using var running = Start(harness, logs, enabled: "true", interval: TimeSpan.FromMilliseconds(200));

        await logs.WaitFor(message => message == "Credential cleanup failed; the next run is in 00:00:00.2000000.");
        using var client = running.CreateClient();
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/health")).StatusCode);
        await harness.Scalar<object>("ALTER TABLE mcp_api_tokens_unavailable RENAME TO mcp_api_tokens");
        await logs.WaitFor(message => message.StartsWith(Deleted, StringComparison.Ordinal) &&
            message.Contains(" 1 revoked personal MCP tokens", StringComparison.Ordinal));
        Assert.Equal(0L, await harness.Scalar<long>("SELECT count(*) FROM mcp_api_tokens"));
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/health")).StatusCode);
    }

    /// <summary>A personal token revoked at the harness start, with the clock moved past its retention.</summary>
    private static async Task<string> RevokedToken(McpTestHarness harness)
    {
        using var browser = await harness.Browser("alice");
        var household = await McpTestHarness.CreateHousehold(browser, "Home");
        var token = await McpTestHarness.CreateToken(browser, household);
        using var revoked = await browser.DeleteAsync($"{McpTestHarness.Tokens(household)}/{token.GetProperty("id").GetGuid()}");
        Assert.Equal(HttpStatusCode.NoContent, revoked.StatusCode);
        harness.Clock.Now = McpTestHarness.Start.AddDays(30);
        return token.GetProperty("token").GetString()!;
    }

    /// <summary>A second host on the harness database with the cleanup setting overridden (null: unset).</summary>
    private static WebApplicationFactory<Program> Start(McpTestHarness harness, CapturedLogs logs, string? enabled,
        TimeSpan interval)
    {
        var factory = harness.Factory.WithWebHostBuilder(builder => builder
            .ConfigureAppConfiguration((_, settings) => settings.AddInMemoryCollection(
                new Dictionary<string, string?> { [CredentialCleanupOptions.EnabledSetting] = enabled }))
            .ConfigureLogging(logs.Register)
            .ConfigureTestServices(services => services.AddSingleton(Options(interval))));
        _ = factory.Services;
        return factory;
    }

    private static CredentialCleanupOptions Options(TimeSpan interval) =>
        new() { StartupDelay = TimeSpan.Zero, Interval = interval, BatchPause = TimeSpan.Zero };

    /// <summary>Formatted messages of the cleanup worker's log.</summary>
    private sealed class CapturedLogs : ILoggerProvider
    {
        private readonly ConcurrentQueue<string> messages = new();

        public IReadOnlyCollection<string> Messages => messages;

        /// <summary>
        /// Adds this provider and lets the worker's Information logs reach it whatever the configured
        /// levels are (CI sets Logging__LogLevel__Default=Error).
        /// </summary>
        public void Register(ILoggingBuilder logging) => logging.AddProvider(this)
            .AddFilter<CapturedLogs>(typeof(CredentialCleanupWorker).FullName, LogLevel.Information);

        public ILogger CreateLogger(string categoryName) =>
            categoryName == typeof(CredentialCleanupWorker).FullName ? new Logger(messages) : Microsoft.Extensions.Logging.Abstractions.NullLogger.Instance;

        public async Task<string> WaitFor(Func<string, bool> match)
        {
            var deadline = DateTime.UtcNow + Timeout;
            while (true)
            {
                if (messages.FirstOrDefault(match) is { } found)
                    return found;
                Assert.True(DateTime.UtcNow < deadline, "Expected log message never appeared: " + string.Join(" | ", messages));
                await Task.Delay(20);
            }
        }

        public void Dispose() { }

        private sealed class Logger(ConcurrentQueue<string> messages) : ILogger
        {
            public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
            public bool IsEnabled(LogLevel logLevel) => true;

            public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
                Func<TState, Exception?, string> formatter) => messages.Enqueue(formatter(state, exception));
        }
    }
}
