using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Npgsql;
using Xunit;
using static FreshDays.Tests.RecognitionTestKit;

namespace FreshDays.Tests;

public class RecognitionPrivacyTests
{
    private const string GoogleSecret = "GOOGLE-RAW-ERROR-d41c";
    private static readonly string[] Names = ["隱私雞蛋", "隱私鮮奶", "隱私香蕉", "隱私豆腐"];

    [Fact]
    public async Task PhotosRecordingsNamesAndTheKeyStayOutOfLogsFilesAndTheDatabase()
    {
        var started = DateTime.UtcNow.AddSeconds(-1);
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        var photo = Jpeg(4096);
        var recording = Wav(TimeSpan.FromSeconds(2));
        kit.Gemini.Enqueue(Items(new { name = Names[0], quantity = 2, unit = "盒" }));
        kit.Gemini.Enqueue(Items(new { name = Names[1], quantity = 1, unit = "瓶", location = "freezer" }));
        kit.Gemini.Enqueue(new HttpResponseMessage(HttpStatusCode.Forbidden)
        {
            Content = new StringContent($$$"""{"error": {"message": "{{{GoogleSecret}}} key {{{ApiKey}}} rejected"}}"""),
        });

        using var photoResponse = await Recognize(browser, household, photo, "image/jpeg");
        using var voiceResponse = await Recognize(browser, household, recording, "audio/wav");
        using var failed = await Recognize(browser, household, photo, "image/jpeg");
        using var qr = await Qr(browser, household, new { items = new[] { new { name = Names[2], quantity = 1, unit = "串" } } });
        using var batch = await Batch(browser, household, new
        {
            requestId = Guid.NewGuid(),
            items = new[] { new { name = Names[3], quantity = 1, unit = "盒", location = "fridge", category = "protein", expiresAt = (string?)null } },
        });

        Assert.Equal(HttpStatusCode.OK, photoResponse.StatusCode);
        Assert.Equal(HttpStatusCode.OK, voiceResponse.StatusCode);
        await AssertError(failed, HttpStatusCode.BadGateway, "ai_failed");
        Assert.Equal(HttpStatusCode.OK, qr.StatusCode);
        Assert.Equal(HttpStatusCode.Created, batch.StatusCode);
        var responses = string.Concat(await Task.WhenAll(new[] { photoResponse, voiceResponse, failed, qr, batch }
            .Select(response => response.Content.ReadAsStringAsync())));
        var status = await (await Status(browser, household)).Content.ReadAsStringAsync();
        Assert.DoesNotContain(ApiKey, responses + status);
        Assert.DoesNotContain(GoogleSecret, responses);

        string[] secrets =
        [
            ApiKey, PhotoMarker, VoiceMarker, GoogleSecret, Convert.ToBase64String(photo), Convert.ToBase64String(recording),
            Convert.ToBase64String(photo)[..40], Convert.ToBase64String(recording)[..40], .. Names,
        ];

        // Logs: only the source, item count, time taken and error category.
        var logs = kit.Logs.All.ToArray();
        Assert.DoesNotContain(logs, text => secrets.Any(text.Contains));
        Assert.DoesNotContain(kit.Logs.Messages, message => message.Category.StartsWith("System.Net.Http.HttpClient.Gemini", StringComparison.Ordinal));
        var recognitionLogs = kit.Logs.Messages.Where(message => message.Category == typeof(FreshDays.GeminiClient).FullName)
            .Select(message => message.Message).ToArray();
        Assert.Equal(3, recognitionLogs.Length);
        Assert.Matches(@"^AI recognition finished: source Image, 1 items, \d+ ms$", recognitionLogs[0]);
        Assert.Matches(@"^AI recognition finished: source Voice, 1 items, \d+ ms$", recognitionLogs[1]);
        Assert.Matches(@"^AI recognition failed: source Image, error http_403, \d+ ms$", recognitionLogs[2]);

        // The database: recognition wrote nothing, and no table holds a photo or recording.
        var database = await Dump(kit.Harness);
        Assert.DoesNotContain(database, text => new[] { PhotoMarker, VoiceMarker, ApiKey, Convert.ToBase64String(photo)[..40],
            Convert.ToBase64String(recording)[..40], Names[0], Names[1], Names[2] }.Any(text.Contains));
        Assert.Contains(database, text => text.Contains(Names[3]));

        // Files: nothing written since the test began holds the photo or the recording, raw or in Base64.
        byte[][] uploads =
        [
            Encoding.ASCII.GetBytes(PhotoMarker), Encoding.ASCII.GetBytes(VoiceMarker),
            Encoding.ASCII.GetBytes(Convert.ToBase64String(photo)[..40]), Encoding.ASCII.GetBytes(Convert.ToBase64String(recording)[..40]),
        ];
        foreach (var folder in new[] { System.IO.Path.GetTempPath(), AppContext.BaseDirectory, Directory.GetCurrentDirectory() }.Distinct())
            foreach (var file in Written(folder, started))
                Assert.False(Holds(file, uploads), $"{file} holds an upload.");
    }

    [Theory]
    [InlineData(null, "gemini-3.8-flash")]
    [InlineData("  ", "gemini-3.8-flash")]
    [InlineData(" gemini-next ", "gemini-next")]
    [InlineData("models/with space", "models%2Fwith%20space")]
    public async Task TheModelIsConfigurableAndDefaultsToGemini38Flash(string? model, string inUrl)
    {
        await using var kit = await Create(model: model);
        var (browser, household) = await kit.Owner();

        using var response = await Photo(browser, household);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal($"https://generativelanguage.googleapis.com/v1beta/models/{inUrl}:generateContent",
            Assert.Single(kit.Gemini.Requests).Uri.AbsoluteUri);
        var settings = kit.Factory.Services.GetRequiredService<FreshDays.GeminiSettings>();
        Assert.DoesNotContain(ApiKey, settings.ToString());
    }

    [Fact]
    public void ComposeForwardsTheGeminiSettingsAndTheExampleKeepsTheKeyBlank()
    {
        var root = AppContext.BaseDirectory;
        while (!File.Exists(System.IO.Path.Combine(root, "compose.yaml")))
            root = System.IO.Path.GetDirectoryName(root)!;

        var compose = File.ReadAllText(System.IO.Path.Combine(root, "compose.yaml"));
        Assert.Contains("Gemini__ApiKey: ${Gemini__ApiKey:-}", compose);
        Assert.Contains("Gemini__Model: ${Gemini__Model:-gemini-3.8-flash}", compose);
        var example = File.ReadAllLines(System.IO.Path.Combine(root, ".env.example"));
        Assert.Contains("Gemini__ApiKey=", example);
        Assert.Contains("Gemini__Model=gemini-3.8-flash", example);
    }

    /// <summary>Every row of every table in the test schema, as text.</summary>
    private static async Task<List<string>> Dump(McpTestHarness harness)
    {
        await using var source = NpgsqlDataSource.Create(harness.ConnectionString);
        var tables = new List<string>();
        await using (var command = source.CreateCommand(
                         "SELECT quote_ident(table_name) FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'"))
        await using (var reader = await command.ExecuteReaderAsync())
            while (await reader.ReadAsync())
                tables.Add(reader.GetString(0));

        Assert.Contains("inventory_items", tables);
        var rows = new List<string>();
        foreach (var table in tables)
        {
            await using var command = source.CreateCommand($"SELECT row_to_json(t)::text FROM {table} t");
            await using var reader = await command.ExecuteReaderAsync();
            while (await reader.ReadAsync())
                rows.Add(reader.GetString(0));
        }
        return rows;
    }

    private static IEnumerable<string> Written(string folder, DateTime since)
    {
        var options = new EnumerationOptions { RecurseSubdirectories = true, IgnoreInaccessible = true, AttributesToSkip = 0 };
        return Directory.EnumerateFiles(folder, "*", options).Where(file =>
        {
            try
            {
                var info = new FileInfo(file);
                return info.LastWriteTimeUtc >= since && info.Length < 64 * 1024 * 1024;
            }
            catch (IOException)
            {
                return false;
            }
        });
    }

    private static bool Holds(string file, byte[][] needles)
    {
        try
        {
            var bytes = File.ReadAllBytes(file);
            return needles.Any(needle => bytes.AsSpan().IndexOf(needle) >= 0);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            return false;
        }
    }
}
