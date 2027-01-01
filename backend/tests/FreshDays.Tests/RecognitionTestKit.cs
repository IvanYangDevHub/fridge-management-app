using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Xunit;

namespace FreshDays.Tests;

/// <summary>
/// Phase two with a fake Gemini API. Every test talks to <see cref="FakeGemini"/>; nothing ever reaches Google.
/// </summary>
internal sealed class RecognitionTestKit : IAsyncDisposable
{
    public const string ApiKey = "test-gemini-key-must-stay-secret";

    private RecognitionTestKit(McpTestHarness harness, WebApplicationFactory<Program> factory)
    {
        Harness = harness;
        Factory = factory;
    }

    public McpTestHarness Harness { get; }
    public WebApplicationFactory<Program> Factory { get; }
    public FakeGemini Gemini { get; } = new();
    public CapturedLogs Logs { get; } = new();
    public McpTestHarness.ManualTime Clock => Harness.Clock;

    /// <summary>
    /// When set, a request's first read of its body waits for this first, so a test can hold a request while its body
    /// is still arriving. Requests that started before it was set are not affected.
    /// </summary>
    public Func<CancellationToken, Task>? BeforeBodyRead { get; set; }

    /// <summary>
    /// Starts the app. <paramref name="apiKey"/> and <paramref name="model"/> become the Gemini settings when not null;
    /// <paramref name="clock"/> replaces the harness clock, for tests that control the 30-second timeout.
    /// </summary>
    public static async Task<RecognitionTestKit> Create(string? apiKey = ApiKey, string? model = null,
        TimeProvider? clock = null)
    {
        var harness = await McpTestHarness.Create();
        RecognitionTestKit kit = null!;
        var settings = new Dictionary<string, string?>();
        if (apiKey is not null)
            settings["Gemini:ApiKey"] = apiKey;
        if (model is not null)
            settings["Gemini:Model"] = model;
        var factory = harness.Factory.WithWebHostBuilder(builder => builder
            .ConfigureAppConfiguration((_, config) => config.AddInMemoryCollection(settings))
            .ConfigureLogging(logging => kit.Logs.Register(logging))
            .ConfigureTestServices(services =>
            {
                services.AddHttpClient("Gemini").ConfigurePrimaryHttpMessageHandler(() => kit.Gemini);
                services.AddSingleton<IStartupFilter>(new BodyReadHook(() => kit.BeforeBodyRead));
                if (clock is not null)
                    services.AddSingleton(clock);
            }));
        kit = new RecognitionTestKit(harness, factory);
        return kit;
    }

    public HttpClient Anonymous() =>
        Factory.CreateClient(new WebApplicationFactoryClientOptions { BaseAddress = new("https://localhost") });

    public async Task<HttpClient> Browser(string subject)
    {
        var client = Anonymous();
        using var response = await Harness.SignIn(client, subject);
        response.EnsureSuccessStatusCode();
        return client;
    }

    /// <summary>A signed-in owner and their new household.</summary>
    public async Task<(HttpClient Browser, Guid Household)> Owner(string subject = "owner")
    {
        var browser = await Browser(subject);
        return (browser, await McpTestHarness.CreateHousehold(browser, "Home"));
    }

    public static string Path(Guid household, string rest = "") => $"/api/households/{household}/inventory{rest}";

    public static Task<HttpResponseMessage> Status(HttpClient client, Guid household) =>
        client.GetAsync(Path(household, "/recognition/status"));

    public static Task<HttpResponseMessage> Recognize(HttpClient client, Guid household, byte[] body,
        string contentType, CancellationToken cancellationToken = default)
    {
        var content = new ByteArrayContent(body);
        content.Headers.ContentType = MediaTypeHeaderValue.Parse(contentType);
        return client.PostAsync(Path(household, "/recognition"), content, cancellationToken);
    }

    public static Task<HttpResponseMessage> Photo(HttpClient client, Guid household, CancellationToken cancellationToken = default) =>
        Recognize(client, household, Jpeg(), "image/jpeg", cancellationToken);

    public static Task<HttpResponseMessage> Voice(HttpClient client, Guid household) =>
        Recognize(client, household, Wav(TimeSpan.FromSeconds(1)), "audio/wav");

    public static Task<HttpResponseMessage> Json(HttpClient client, string path, string json,
        string contentType = "application/json")
    {
        var content = new StringContent(json, Encoding.UTF8);
        content.Headers.ContentType = MediaTypeHeaderValue.Parse(contentType);
        return client.PostAsync(path, content);
    }

    /// <summary>
    /// Posts <paramref name="body"/>, either with a Content-Length or, when <paramref name="chunked"/>, as a chunked
    /// stream whose size the server only learns by reading it.
    /// </summary>
    public static Task<HttpResponseMessage> Send(HttpClient client, string path, byte[] body, string contentType, bool chunked)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, path)
        {
            Content = chunked ? new StreamContent(new MemoryStream(body)) : new ByteArrayContent(body),
        };
        request.Headers.TransferEncodingChunked = chunked;
        request.Content.Headers.ContentType = MediaTypeHeaderValue.Parse(contentType);
        if (chunked)
            request.Content.Headers.ContentLength = null;
        return client.SendAsync(request);
    }

    public static Task<HttpResponseMessage> Qr(HttpClient client, Guid household, object body) =>
        Json(client, Path(household, "/recognition/qr"), JsonSerializer.Serialize(body));

    public static Task<HttpResponseMessage> Batch(HttpClient client, Guid household, object body) =>
        Json(client, Path(household, "/batch"), JsonSerializer.Serialize(body));

    /// <summary>A marker that appears in every fake photo, so tests can look for the photo's bytes anywhere.</summary>
    public const string PhotoMarker = "PHOTO-PRIVATE-MARKER-7f3a";

    /// <summary>A marker that appears in every fake recording.</summary>
    public const string VoiceMarker = "VOICE-PRIVATE-MARKER-c91e";

    /// <summary>The smallest JPEG shape the server accepts: SOI, some bytes, EOI.</summary>
    public static byte[] Jpeg(int size = 0)
    {
        var marker = Encoding.ASCII.GetBytes(PhotoMarker);
        var body = new byte[Math.Max(size, marker.Length + 6)];
        body[0] = 0xFF;
        body[1] = 0xD8;
        body[2] = 0xFF;
        body[3] = 0xE0;
        marker.CopyTo(body, 4);
        body[^2] = 0xFF;
        body[^1] = 0xD9;
        return body;
    }

    /// <summary>
    /// A RIFF WAV holding <paramref name="length"/> of audio. The format fields default to 16 kHz mono 16-bit PCM;
    /// <paramref name="extra"/> inserts a chunk before fmt, and the samples start with <see cref="VoiceMarker"/>.
    /// </summary>
    public static byte[] Wav(TimeSpan length, int format = 1, int channels = 1, int sampleRate = 16_000, int bits = 16,
        byte[]? extra = null, int? dataSize = null)
    {
        var samples = (int)(length.TotalSeconds * sampleRate) * channels * bits / 8;
        using var stream = new MemoryStream();
        using var writer = new BinaryWriter(stream);
        writer.Write("RIFF"u8);
        writer.Write(0);
        writer.Write("WAVE"u8);
        if (extra is not null)
            writer.Write(extra);
        writer.Write("fmt "u8);
        writer.Write(16);
        writer.Write((short)format);
        writer.Write((short)channels);
        writer.Write(sampleRate);
        writer.Write(sampleRate * channels * bits / 8);
        writer.Write((short)(channels * bits / 8));
        writer.Write((short)bits);
        writer.Write("data"u8);
        writer.Write(dataSize ?? samples);
        var data = new byte[samples];
        Encoding.ASCII.GetBytes(VoiceMarker).CopyTo(data, 0);
        writer.Write(data);
        writer.Flush();
        var wav = stream.ToArray();
        BitConverter.GetBytes(wav.Length - 8).CopyTo(wav, 4);
        return wav;
    }

    /// <summary>The JSON body; it is buffered, so it can be read again.</summary>
    public static async Task<JsonElement> Body(HttpResponseMessage response) =>
        JsonDocument.Parse(await response.Content.ReadAsStringAsync()).RootElement.Clone();

    public static async Task AssertError(HttpResponseMessage response, HttpStatusCode status, string code)
    {
        Assert.Equal(status, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        var body = await Body(response);
        Assert.Equal(code, body.GetProperty("code").GetString());
        Assert.False(string.IsNullOrWhiteSpace(body.GetProperty("message").GetString()));
    }

    public static void AssertQuota(JsonElement quota, int used, string resetsAt)
    {
        Assert.Equal(["limit", "used", "remaining", "resetsAt"], quota.EnumerateObject().Select(property => property.Name));
        Assert.Equal(30, quota.GetProperty("limit").GetInt32());
        Assert.Equal(used, quota.GetProperty("used").GetInt32());
        Assert.Equal(30 - used, quota.GetProperty("remaining").GetInt32());
        Assert.Equal(resetsAt, quota.GetProperty("resetsAt").GetString());
    }

    /// <summary>A Gemini generateContent reply whose text part is <paramref name="json"/>.</summary>
    public static HttpResponseMessage Reply(string json, string finishReason = "STOP") => new(HttpStatusCode.OK)
    {
        Content = JsonContent.Create(new
        {
            candidates = new[]
            {
                new { content = new { role = "model", parts = new[] { new { text = json } } }, finishReason },
            },
        }),
    };

    /// <summary>A reply listing <paramref name="items"/> as Gemini would return them.</summary>
    public static HttpResponseMessage Items(params object[] items) =>
        Reply(JsonSerializer.Serialize(new { items }));

    /// <summary>Stops this app first: disposing the harness does not stop apps derived from its factory.</summary>
    public async ValueTask DisposeAsync()
    {
        await Factory.DisposeAsync();
        await Harness.DisposeAsync();
        Gemini.Dispose();
    }

    /// <summary>
    /// Stands in for generativelanguage.googleapis.com. Each request takes the next queued reply (by default an empty
    /// item list); a reply can also wait for the test, so requests can be held in flight.
    /// </summary>
    internal sealed class FakeGemini : HttpMessageHandler
    {
        private readonly ConcurrentQueue<Func<CancellationToken, Task<HttpResponseMessage>>> replies = new();
        private readonly ConcurrentQueue<Recorded> requests = new();

        public IReadOnlyCollection<Recorded> Requests => requests;

        public void Enqueue(HttpResponseMessage reply) => replies.Enqueue(_ => Task.FromResult(reply));

        public void Enqueue(Func<CancellationToken, Task<HttpResponseMessage>> reply) => replies.Enqueue(reply);

        /// <summary>Queues a reply that waits until the returned gate opens; <c>Entered</c> completes once it is reached.</summary>
        public Gate Hold(Func<HttpResponseMessage>? reply = null)
        {
            var gate = new Gate();
            replies.Enqueue(async cancellationToken =>
            {
                gate.Enter();
                await gate.Wait(cancellationToken);
                return (reply ?? (() => Items()))();
            });
            return gate;
        }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request,
            CancellationToken cancellationToken)
        {
            requests.Enqueue(new Recorded(request.Method, request.RequestUri!,
                request.Headers.ToDictionary(header => header.Key, header => string.Join(",", header.Value)),
                request.Content!.Headers.ContentType?.MediaType,
                JsonDocument.Parse(await request.Content.ReadAsStringAsync(cancellationToken)).RootElement.Clone()));
            return replies.TryDequeue(out var reply) ? await reply(cancellationToken) : Items();
        }
    }

    /// <summary>Wraps every request body so its first read runs the kit's <see cref="BeforeBodyRead"/>, if any.</summary>
    private sealed class BodyReadHook(Func<Func<CancellationToken, Task>?> hook) : IStartupFilter
    {
        public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
        {
            app.Use((context, nextMiddleware) =>
            {
                if (hook() is { } wait)
                    context.Request.Body = new HookedStream(context.Request.Body, wait);
                return nextMiddleware(context);
            });
            next(app);
        };
    }

    private sealed class HookedStream(Stream inner, Func<CancellationToken, Task> wait) : Stream
    {
        private Func<CancellationToken, Task>? pending = wait;

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (Interlocked.Exchange(ref pending, null) is { } first)
                await first(cancellationToken);
            return await inner.ReadAsync(buffer, cancellationToken);
        }

        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();

        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }

    internal sealed record Recorded(HttpMethod Method, Uri Uri, Dictionary<string, string> Headers, string? ContentType,
        JsonElement Body);

    internal sealed class Gate
    {
        private readonly TaskCompletionSource entered = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource opened = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public Task Entered => entered.Task;
        public void Enter() => entered.TrySetResult();
        public void Open() => opened.TrySetResult();
        public Task Wait(CancellationToken cancellationToken) => opened.Task.WaitAsync(cancellationToken);
    }

    /// <summary>Every log written by the app, from every category, at every level.</summary>
    internal sealed class CapturedLogs : ILoggerProvider
    {
        private readonly ConcurrentQueue<(string Category, string Message)> messages = new();
        private readonly ConcurrentQueue<string> values = new();

        public IReadOnlyCollection<(string Category, string Message)> Messages => messages;
        public IReadOnlyCollection<string> Values => values;

        /// <summary>Everything logged, formatted messages, structured values and exceptions alike.</summary>
        public IEnumerable<string> All => messages.Select(message => message.Message).Concat(values);

        public void Register(ILoggingBuilder logging) => logging.AddProvider(this).AddFilter<CapturedLogs>(null, LogLevel.Trace)
            .SetMinimumLevel(LogLevel.Trace);

        public ILogger CreateLogger(string categoryName) => new Logger(this, categoryName);

        public void Dispose() { }

        private sealed class Logger(CapturedLogs logs, string category) : ILogger
        {
            public IDisposable? BeginScope<TState>(TState state) where TState : notnull
            {
                logs.values.Enqueue($"scope={state}");
                return null;
            }

            public bool IsEnabled(LogLevel logLevel) => true;

            public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
                Func<TState, Exception?, string> formatter)
            {
                logs.messages.Enqueue((category, formatter(state, exception)));
                if (exception is not null)
                    logs.values.Enqueue(exception.ToString());
                if (state is IEnumerable<KeyValuePair<string, object?>> pairs)
                    foreach (var pair in pairs)
                        logs.values.Enqueue($"{pair.Key}={pair.Value}");
            }
        }
    }
}
