using System.Net;
using System.Net.Http.Headers;
using System.Text;
using Xunit;
using static FreshDays.Tests.RecognitionTestKit;

namespace FreshDays.Tests;

public class RecognitionUploadApiTests
{
    private const int MiB = 1024 * 1024;

    /// <summary>The fmt chunk body of 16 kHz mono 16-bit PCM.</summary>
    private static readonly byte[] Pcm = [1, 0, 1, 0, 0x80, 0x3E, 0, 0, 0x00, 0x7D, 0, 0, 2, 0, 16, 0];

    /// <summary>The fmt chunk body of 16 kHz stereo 16-bit PCM.</summary>
    private static readonly byte[] Stereo = [1, 0, 2, 0, 0x80, 0x3E, 0, 0, 0x00, 0xFA, 0, 0, 4, 0, 16, 0];

    [Theory]
    [InlineData("image/png")]
    [InlineData("audio/mpeg")]
    [InlineData("audio/webm")]
    [InlineData("application/json")]
    [InlineData("multipart/form-data; boundary=x")]
    [InlineData(null)]
    public async Task OnlyJpegPhotosAndWavRecordingsAreAccepted(string? contentType)
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        var content = new ByteArrayContent(Jpeg());
        content.Headers.ContentType = contentType is null ? null : MediaTypeHeaderValue.Parse(contentType);

        using var response = await browser.PostAsync(Path(household, "/recognition"), content);

        await AssertError(response, HttpStatusCode.UnsupportedMediaType, "unsupported_media_type");
        await AssertNothingSent(kit, browser, household);
    }

    [Theory]
    [InlineData("image/jpeg", 3 * MiB + 1, false)]
    [InlineData("image/jpeg", 3 * MiB + 1, true)]
    [InlineData("audio/wav", 2 * MiB + 1, false)]
    [InlineData("audio/wav", 2 * MiB + 1, true)]
    public async Task UploadsOverTheLimitAreTooLargeWithOrWithoutAContentLength(string contentType, int size, bool streamed)
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        var body = contentType == "image/jpeg" ? Jpeg(size) : Wav(TimeSpan.FromSeconds(1));
        Array.Resize(ref body, size);

        using var response = await Send(browser, household, body, contentType, streamed);

        await AssertError(response, HttpStatusCode.RequestEntityTooLarge, "payload_too_large");
        await AssertNothingSent(kit, browser, household);
    }

    [Theory]
    [InlineData("image/jpeg", false)]
    [InlineData("IMAGE/JPEG; quality=high", true)]
    [InlineData("audio/wav", false)]
    [InlineData("Audio/WAV; codecs=1", true)]
    public async Task UploadsUpToTheLimitAreRecognizedAndParametersAreIgnored(string contentType, bool streamed)
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        // A full 3 MiB photo, or exactly 60 seconds of audio with a LIST chunk of odd size (padded) before fmt.
        var body = contentType.StartsWith("image", StringComparison.OrdinalIgnoreCase)
            ? Jpeg(3 * MiB)
            : Wav(TimeSpan.FromSeconds(60), extra: [.. "LIST"u8, 3, 0, 0, 0, 1, 2, 3, 0]);

        using var response = await Send(browser, household, body, contentType, streamed);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal(body, Assert.Single(kit.Gemini.Requests).Body.GetProperty("contents")[0].GetProperty("parts")[0]
            .GetProperty("inlineData").GetProperty("data").GetBytesFromBase64());
    }

    public static TheoryData<string, byte[]> CorruptUploads => new()
    {
        { "empty photo", [] },
        { "not a JPEG", Encoding.ASCII.GetBytes("GIF89a not a jpeg") },
        { "JPEG without EOI", Jpeg()[..^1] },
        { "JPEG without a segment", [0xFF, 0xD8, 0x00, 0xFF, 0xD9] },
        { "empty recording", [] },
        { "not RIFF", Chunks("RIFX", "WAVE", ("fmt ", Pcm), ("data", new byte[2])) },
        { "not WAVE", Chunks("RIFF", "AVI ", ("fmt ", Pcm), ("data", new byte[2])) },
        { "header only", Chunks("RIFF", "WAVE") },
        { "float samples", Wav(TimeSpan.FromSeconds(1), format: 3) },
        { "stereo", Wav(TimeSpan.FromSeconds(1), channels: 2) },
        { "44.1 kHz", Wav(TimeSpan.FromSeconds(1), sampleRate: 44_100) },
        { "8-bit", Wav(TimeSpan.FromSeconds(1), bits: 8) },
        { "short fmt", Chunks("RIFF", "WAVE", ("fmt ", Pcm[..14]), ("data", new byte[2])) },
        { "data before fmt", Chunks("RIFF", "WAVE", ("data", new byte[2]), ("fmt ", Pcm)) },
        // Exactly one fmt chunk, before data: a later fmt cannot change the format the samples were checked against.
        { "second fmt", Chunks("RIFF", "WAVE", ("fmt ", Pcm), ("fmt ", Pcm), ("data", new byte[2])) },
        { "stereo fmt after data", Chunks("RIFF", "WAVE", ("fmt ", Pcm), ("data", new byte[2]), ("fmt ", Stereo)) },
        { "same fmt after data", Chunks("RIFF", "WAVE", ("fmt ", Pcm), ("data", new byte[2]), ("fmt ", Pcm)) },
        { "stereo fmt then PCM fmt", Chunks("RIFF", "WAVE", ("fmt ", Stereo), ("fmt ", Pcm), ("data", new byte[2])) },
        { "data without fmt", Chunks("RIFF", "WAVE", ("LIST", [1, 2]), ("data", new byte[2])) },
        { "no data", Chunks("RIFF", "WAVE", ("fmt ", Pcm)) },
        { "empty data", Chunks("RIFF", "WAVE", ("fmt ", Pcm), ("data", [])) },
        { "half a sample", Chunks("RIFF", "WAVE", ("fmt ", Pcm), ("data", new byte[3]), ("pad ", [])) },
        { "truncated data", Wav(TimeSpan.FromSeconds(1), dataSize: 40_000) },
        { "streaming size", Wav(TimeSpan.FromSeconds(1), dataSize: -1) },
        { "truncated chunk header", Sized([.. Chunks("RIFF", "WAVE", ("fmt ", Pcm)), .. "dat"u8]) },
        // The whole file is read: a short first data chunk cannot hide over 60 seconds in a second one.
        { "second data chunk", Chunks("RIFF", "WAVE", ("fmt ", Pcm), ("data", new byte[2]), ("data", new byte[61 * 32_000])) },
        { "chunk past the end after data", Sized([.. Chunks("RIFF", "WAVE", ("fmt ", Pcm), ("data", new byte[2])), .. "LIST"u8, 100, 0, 0, 0, 1, 2, 3, 4]) },
        { "torn chunk header after data", Sized([.. Chunks("RIFF", "WAVE", ("fmt ", Pcm), ("data", new byte[2])), .. "LI"u8]) },
        // The RIFF size must cover exactly the rest of the file: here the container ends after fmt, leaving the
        // data chunk outside it.
        { "data outside the RIFF container", Declared(Wav(TimeSpan.FromSeconds(1)), 4 + 24) },
        { "RIFF size short of the file", Declared(Wav(TimeSpan.FromSeconds(1)), 32_000 + 4 + 24 + 8 - 2) },
        { "RIFF size past the file", Declared(Wav(TimeSpan.FromSeconds(1)), 32_000 + 4 + 24 + 8 + 2) },
        { "RIFF size of a streaming writer", Declared(Wav(TimeSpan.FromSeconds(1)), uint.MaxValue) },
        { "bytes after a RIFF container", [.. Wav(TimeSpan.FromSeconds(1)), 0, 0] },
    };

    [Theory]
    [MemberData(nameof(CorruptUploads))]
    public async Task CorruptPhotosAndRecordingsAreInvalidRequests(string upload, byte[] body)
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();

        using var response = await Recognize(browser, household, body,
            upload.Contains("photo") || upload.Contains("JPEG") ? "image/jpeg" : "audio/wav");

        await AssertError(response, HttpStatusCode.BadRequest, "invalid_request");
        await AssertNothingSent(kit, browser, household);
    }

    [Fact]
    public async Task ChunksAroundTheDataChunkAreSkipped()
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        // LIST chunks before fmt, between fmt and data, and after data (odd sized, with and without its pad byte,
        // the RIFF size matching either way), and a file ending with the data chunk itself.
        var body = Chunks("RIFF", "WAVE", ("LIST", [1, 2, 3]), ("fmt ", Pcm), ("LIST", [4]), ("data", new byte[32_000]),
            ("LIST", [5, 6, 7]));
        var recordings = new[] { body, Sized(body[..^1]), Wav(TimeSpan.FromSeconds(1)) };
        foreach (var recording in recordings)
        {
            Assert.Equal(recording.Length - 8, BitConverter.ToInt32(recording, 4));
            using var response = await Recognize(browser, household, recording, "audio/wav");

            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        }
        Assert.Equal(3, kit.Gemini.Requests.Count);
    }

    [Fact]
    public async Task RecordingsOverSixtySecondsAreTooLong()
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        var recording = Wav(TimeSpan.FromSeconds(60) + TimeSpan.FromMilliseconds(1));

        using var response = await Recognize(browser, household, recording, "audio/wav");

        Assert.True(recording.Length < 2 * MiB);
        await AssertError(response, HttpStatusCode.BadRequest, "audio_too_long");
        await AssertNothingSent(kit, browser, household);
    }

    private static Task<HttpResponseMessage> Send(HttpClient browser, Guid household, byte[] body, string contentType,
        bool streamed) =>
        RecognitionTestKit.Send(browser, Path(household, "/recognition"), body, contentType, streamed);

    private static async Task AssertNothingSent(RecognitionTestKit kit, HttpClient browser, Guid household)
    {
        Assert.Empty(kit.Gemini.Requests);
        AssertQuota((await Body(await Status(browser, household))).GetProperty("quota"), 0, "2026-12-22T00:00:00+08:00");
    }

    /// <summary>A RIFF file of the given chunks, each padded to an even size, whose RIFF size covers the rest of it.</summary>
    private static byte[] Chunks(string riff, string wave, params (string Id, byte[] Body)[] chunks)
    {
        using var stream = new MemoryStream();
        using var writer = new BinaryWriter(stream);
        writer.Write(Encoding.ASCII.GetBytes(riff));
        writer.Write(0);
        writer.Write(Encoding.ASCII.GetBytes(wave));
        foreach (var (id, body) in chunks)
        {
            writer.Write(Encoding.ASCII.GetBytes(id));
            writer.Write(body.Length);
            writer.Write(body);
            if (body.Length % 2 == 1)
                writer.Write((byte)0);
        }
        writer.Flush();
        return Sized(stream.ToArray());
    }

    /// <summary>The file with its RIFF size set to cover exactly the rest of it.</summary>
    private static byte[] Sized(byte[] riff) => Declared(riff, (uint)riff.Length - 8);

    /// <summary>A copy of the file whose RIFF header declares <paramref name="size"/>.</summary>
    private static byte[] Declared(byte[] riff, uint size)
    {
        var copy = riff.ToArray();
        BitConverter.GetBytes(size).CopyTo(copy, 4);
        return copy;
    }
}
