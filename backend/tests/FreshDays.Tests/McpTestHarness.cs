using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.Configuration;
using Npgsql;
using Xunit;

namespace FreshDays.Tests;

internal sealed class McpTestHarness : IAsyncDisposable
{
    // 2026-12-21 10:00 in Asia/Taipei.
    public static readonly DateTimeOffset Start = new(2026, 12, 21, 2, 0, 0, TimeSpan.Zero);

    private readonly PostgresTestDatabase database = new();
    private readonly GoogleTestIdentityProvider google = new();
    private WebApplicationFactory<Program> phaseOne = null!;
    private int rpcId;

    public ManualTime Clock { get; } = new(Start);
    public string ConnectionString => database.IsolatedConnectionString;
    public WebApplicationFactory<Program> Factory { get; private set; } = null!;

    /// <summary>Starts phase two; <paramref name="adminEmails"/>, when given, becomes the ADMIN_EMAILS setting.</summary>
    public static async Task<McpTestHarness> Create(string? adminEmails = null)
    {
        var harness = new McpTestHarness();
        await harness.database.Initialize();
        harness.phaseOne = harness.database.CreateFactory();
        harness.Factory = harness.google.Configure(harness.phaseOne, harness.Clock);
        if (adminEmails is not null)
            harness.Factory = harness.Factory.WithWebHostBuilder(builder => builder.ConfigureAppConfiguration((_, settings) =>
                settings.AddInMemoryCollection(new Dictionary<string, string?> { ["ADMIN_EMAILS"] = adminEmails })));
        return harness;
    }

    public HttpClient Anonymous() =>
        Factory.CreateClient(new WebApplicationFactoryClientOptions { BaseAddress = new("https://localhost") });

    public async Task<HttpClient> Browser(string subject, string? email = null)
    {
        var client = Anonymous();
        using var response = await SignIn(client, subject, email);
        response.EnsureSuccessStatusCode();
        return client;
    }

    public Task<HttpResponseMessage> SignIn(HttpClient client, string subject, string? email = null) =>
        client.PostAsJsonAsync("/api/auth/google", new { credential = google.Credential(subject, email ?? $"{subject}@gmail.com") });

    public static async Task<Guid> CreateHousehold(HttpClient browser, string name)
    {
        using var response = await browser.PostAsJsonAsync("/api/households", new { name });
        response.EnsureSuccessStatusCode();
        return (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
    }

    public static async Task Join(HttpClient owner, HttpClient member, Guid household, string email)
    {
        using var invitation = await owner.PostAsJsonAsync($"/api/households/{household}/invitations", new { email });
        Assert.Equal(HttpStatusCode.Created, invitation.StatusCode);
        var token = (await invitation.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("token").GetString();
        using var redeemed = await member.PostAsJsonAsync("/api/households/invitations/redeem", new { token });
        Assert.Equal(HttpStatusCode.Created, redeemed.StatusCode);
    }

    public static async Task<Guid> UserId(HttpClient browser) =>
        (await browser.GetFromJsonAsync<JsonElement>("/api/auth/session")).GetProperty("userId").GetGuid();

    public static string Tokens(Guid household) => $"/api/households/{household}/mcp-tokens";

    public static async Task<JsonElement> CreateToken(HttpClient browser, Guid household, string name = "Agent")
    {
        using var response = await browser.PostAsJsonAsync(Tokens(household), new { name });
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    public async Task<HttpClient> Agent(HttpClient browser, Guid household) =>
        Agent((await CreateToken(browser, household)).GetProperty("token").GetString());

    public HttpClient Agent(string? token)
    {
        var client = Anonymous();
        if (token is not null)
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        return client;
    }

    public async Task<HttpResponseMessage> Post(HttpClient agent, string method, object? parameters = null)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, "/mcp")
        {
            Content = JsonContent.Create(new { jsonrpc = "2.0", id = Interlocked.Increment(ref rpcId), method, @params = parameters ?? new { } }),
        };
        request.Headers.Accept.ParseAdd("application/json");
        request.Headers.Accept.ParseAdd("text/event-stream");
        request.Headers.Add("MCP-Protocol-Version", "2025-11-25");
        return await agent.SendAsync(request);
    }

    public async Task<JsonElement> Rpc(HttpClient agent, string method, object? parameters = null)
    {
        using var response = await Post(agent, method, parameters);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var text = await response.Content.ReadAsStringAsync();
        if (response.Content.Headers.ContentType?.MediaType == "text/event-stream")
            text = text.Split('\n').Last(line => line.StartsWith("data:", StringComparison.Ordinal))["data:".Length..];
        var message = JsonDocument.Parse(text).RootElement.Clone();
        Assert.False(message.TryGetProperty("error", out var error), error.ToString());
        return message.GetProperty("result");
    }

    /// <summary>Calls a tool that must succeed and returns its JSON payload.</summary>
    public async Task<JsonElement> Call(HttpClient agent, string tool, object? arguments = null)
    {
        var result = await CallRaw(agent, tool, arguments);
        Assert.False(result.TryGetProperty("isError", out var failed) && failed.GetBoolean(), result.ToString());
        return JsonDocument.Parse(Text(result)).RootElement.Clone();
    }

    /// <summary>Calls a tool that must fail and returns its error message.</summary>
    public async Task<string> Fail(HttpClient agent, string tool, object? arguments = null)
    {
        var result = await CallRaw(agent, tool, arguments);
        Assert.True(result.GetProperty("isError").GetBoolean(), result.ToString());
        return Text(result);
    }

    private Task<JsonElement> CallRaw(HttpClient agent, string tool, object? arguments) =>
        Rpc(agent, "tools/call", new { name = tool, arguments = arguments ?? new { } });

    private static string Text(JsonElement result) =>
        result.GetProperty("content")[0].GetProperty("text").GetString()!;

    public async Task<T?> Scalar<T>(string sql, params (string Name, object Value)[] parameters)
    {
        await using var source = NpgsqlDataSource.Create(database.IsolatedConnectionString);
        await using var command = source.CreateCommand(sql);
        foreach (var (name, value) in parameters)
            command.Parameters.AddWithValue(name, value);
        var result = await command.ExecuteScalarAsync();
        return result is DBNull ? default : (T?)result;
    }

    public async ValueTask DisposeAsync()
    {
        await Factory.DisposeAsync();
        await phaseOne.DisposeAsync();
        google.Dispose();
        await database.DisposeAsync();
    }

    internal sealed class ManualTime(DateTimeOffset now) : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = now;
        public override DateTimeOffset GetUtcNow() => Now;
    }
}
