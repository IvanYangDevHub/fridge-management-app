using System.Buffers.Binary;

namespace FreshDays;

/// <summary>What an upload is, judged by its Content-Type and then by the bytes themselves.</summary>
internal enum UploadCheck { Valid, Invalid, AudioTooLong }

/// <summary>
/// Reads request bodies into memory with a size cap and checks uploaded photos and recordings by their actual headers.
/// Nothing is written to disk: the bytes live only in the request's memory.
/// </summary>
internal static class RecognitionUpload
{
    public const int MaxPhotoBytes = 3 * 1024 * 1024;
    public const int MaxVoiceBytes = 2 * 1024 * 1024;
    public const int MaxVoiceSeconds = 60;

    /// <summary>16-bit PCM at 16 kHz mono: 32,000 bytes a second.</summary>
    private const int VoiceBytesPerSecond = 32_000;

    /// <summary>
    /// The first 16 bytes of the only accepted fmt chunk: PCM (1), mono (1), 16,000 Hz, 32,000 bytes a second,
    /// 2-byte frames and 16 bits a sample, all little-endian.
    /// </summary>
    private static readonly byte[] PcmMono16k = [1, 0, 1, 0, 0x80, 0x3E, 0, 0, 0x00, 0x7D, 0, 0, 2, 0, 16, 0];

    /// <summary>The media type without parameters, lowercased, or an empty string when there is none.</summary>
    public static string MediaType(HttpRequest request) =>
        (request.ContentType ?? "").Split(';')[0].Trim().ToLowerInvariant();

    /// <summary>
    /// What the request uploads, by its Content-Type (parameters ignored): a JPEG photo or a WAV recording, with its
    /// size limit and header check; null for any other type.
    /// </summary>
    public static (RecognitionSource Source, int Limit, Func<byte[], UploadCheck> Check)? Kind(HttpRequest request) =>
        MediaType(request) switch
        {
            "image/jpeg" => (RecognitionSource.Image, MaxPhotoBytes, Photo),
            "audio/wav" => (RecognitionSource.Voice, MaxVoiceBytes, Voice),
            _ => null,
        };

    /// <summary>The body, or null when it is larger than <paramref name="limit"/> bytes.</summary>
    public static async Task<byte[]?> Read(HttpRequest request, int limit, CancellationToken cancellationToken)
    {
        if (request.ContentLength > limit)
            return null;

        using var body = new MemoryStream();
        var chunk = new byte[16 * 1024];
        int read;
        while ((read = await request.Body.ReadAsync(chunk, cancellationToken)) > 0)
        {
            if (body.Length + read > limit)
                return null;
            body.Write(chunk, 0, read);
        }
        return body.ToArray();
    }

    /// <summary>A JPEG starts with the SOI marker and a segment marker and ends with the EOI marker.</summary>
    public static UploadCheck Photo(byte[] photo) =>
        photo is [0xFF, 0xD8, 0xFF, .., 0xFF, 0xD9] ? UploadCheck.Valid : UploadCheck.Invalid;

    /// <summary>
    /// A RIFF/WAVE file with exactly one fmt chunk, 16 kHz mono 16-bit PCM, followed by exactly one non-empty data
    /// chunk of whole samples lasting at most <see cref="MaxVoiceSeconds"/> seconds. The RIFF header's size must
    /// cover exactly the rest of the file, so no bytes sit outside the declared container. Every chunk must lie inside
    /// it and the whole file is read, so nothing after the data chunk (a second fmt or data chunk, a chunk running past
    /// the end, a torn chunk header) slips through to Gemini. The last chunk must end at the container's end, with or
    /// without the pad byte of an odd-sized chunk: many writers leave out that final pad byte, and it carries no
    /// data. Other chunks are skipped.
    /// </summary>
    public static UploadCheck Voice(byte[] wav)
    {
        if (wav is not [(byte)'R', (byte)'I', (byte)'F', (byte)'F', _, _, _, _, (byte)'W', (byte)'A', (byte)'V', (byte)'E', ..] ||
            BinaryPrimitives.ReadUInt32LittleEndian(wav.AsSpan(4, 4)) != wav.Length - 8L)
            return UploadCheck.Invalid;

        var fmt = false;
        long? data = null;
        long at = 12;
        while (at + 8 <= wav.Length)
        {
            var id = wav.AsSpan((int)at, 4);
            long size = BinaryPrimitives.ReadUInt32LittleEndian(wav.AsSpan((int)at + 4, 4));
            var start = at + 8;
            if (size > wav.Length - start)
                return UploadCheck.Invalid;

            if (id.SequenceEqual("fmt "u8))
            {
                // A data chunk is only accepted after fmt, so a second fmt also catches one after data.
                if (fmt || size < PcmMono16k.Length || !wav.AsSpan((int)start, PcmMono16k.Length).SequenceEqual(PcmMono16k))
                    return UploadCheck.Invalid;
                fmt = true;
            }
            else if (id.SequenceEqual("data"u8))
            {
                if (data is not null || !fmt || size == 0 || size % 2 != 0)
                    return UploadCheck.Invalid;
                data = size;
            }

            at = start + size + size % 2;
        }
        // Past the end only by the left-out pad byte of an odd-sized last chunk, which is allowed.
        return data is not { } samples || at < wav.Length ? UploadCheck.Invalid
            : samples > MaxVoiceSeconds * VoiceBytesPerSecond ? UploadCheck.AudioTooLong
            : UploadCheck.Valid;
    }
}
