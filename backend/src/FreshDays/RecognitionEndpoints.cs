using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using Npgsql;

namespace FreshDays;

/// <summary>
/// Receipt photo and voice recognition, QR item suggestions and batch saving under
/// <c>/api/households/{householdId}/inventory</c>, with the same access rules as the inventory itself: membership is
/// checked before anything else, so 401 and 403 win over every other error. No transaction or lock is held while a
/// request body arrives or Gemini runs; membership is checked again before anything is returned or written.
/// </summary>
internal static class RecognitionEndpoints
{
    public const int MaxQrBytes = 64 * 1024;
    public const int MaxBatchBytes = 1024 * 1024;

    private static readonly Dictionary<string, string> Messages = new()
    {
        ["invalid_request"] = "請求內容格式不正確。",
        ["audio_too_long"] = "錄音超過 60 秒，請縮短後再試。",
        ["payload_too_large"] = "檔案或請求太大。",
        ["unsupported_media_type"] = "不支援這種檔案或內容格式。",
        ["qr_unreadable"] = "QR 碼的品項無法使用，請改拍發票照片。",
        ["daily_limit_reached"] = "今天的辨識次數已用完，請明天再用。",
        ["recognition_in_progress"] = "這個家庭已有一筆辨識正在進行，請稍候再試。",
        ["recognition_busy"] = "目前辨識的人較多，請稍後再試。",
        ["ai_unavailable"] = "AI 辨識目前無法使用。",
        ["ai_failed"] = "AI 辨識失敗，請稍後再試。",
        ["ai_timeout"] = "AI 辨識逾時，請稍後再試。",
        ["request_conflict"] = "這個 requestId 已用於內容不同的入庫，請重新整理後再試。",
    };

    public static void AddInventoryRecognition(this IServiceCollection services)
    {
        services.AddSingleton(sp => GeminiSettings.From(sp.GetRequiredService<IConfiguration>()));
        services.AddSingleton<RecognitionLimits>();
        services.AddSingleton<GeminiClient>();
        // No request logging for this client: it would see the key header and the uploaded photo or recording.
        // No redirects either: following one would carry the key header, and on 307/308 the upload, to another host.
        // A 3xx is returned as is and fails like any other non-success reply.
        services.AddHttpClient(GeminiClient.HttpClientName, client => client.Timeout = Timeout.InfiniteTimeSpan)
            .ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false })
            .RemoveAllLoggers();
    }

    public static void MapInventoryRecognition(this RouteGroupBuilder households)
    {
        var inventory = households.MapGroup("/{householdId:guid}/inventory");
        inventory.MapGet("/recognition/status", (HttpContext context, Guid householdId, NpgsqlDataSource source,
            GeminiSettings gemini, RecognitionLimits limits) =>
            Member(context, householdId, source, (_, _) => Task.FromResult(Results.Ok(new
            {
                aiAvailable = gemini.Available,
                quota = limits.Quota(householdId),
            }))));
        inventory.MapPost("/recognition", Recognize);
        inventory.MapPost("/recognition/qr", SuggestQr);
        inventory.MapPost("/batch", SaveBatch);
    }

    /// <summary>
    /// Recognizes a JPEG photo or a WAV recording sent as the raw body. Membership is checked in one short
    /// transaction before the body is read, again in another once the upload has arrived and been checked, and a last
    /// time, in a short transaction that also looks up suggestions, before anything is returned, AI errors included.
    /// No transaction or lock is held while the body arrives or Gemini runs. A recognition is counted just before it is sent to Gemini,
    /// whatever happens next.
    /// </summary>
    private static async Task<IResult> Recognize(HttpContext context, Guid householdId, NpgsqlDataSource source,
        GeminiSettings gemini, GeminiClient client, RecognitionLimits limits, TimeProvider clock,
        ILogger<GeminiClient> logger)
    {
        if (!await IsMember(context, householdId, source))
            return Results.Forbid();
        if (!gemini.Available)
            return Error(StatusCodes.Status503ServiceUnavailable, "ai_unavailable");

        // The upload's own error waits for a second membership check, so a member removed while the body arrived gets
        // 403 rather than an upload error, and is neither counted nor sent to Gemini.
        var (upload, invalid) = await ReadUpload(context);
        if (!await IsMember(context, householdId, source))
            return Results.Forbid();
        if (invalid is not null)
            return invalid;
        var (recognition, media) = upload;

        // The quota in a success response is read again below: the recognition may finish after Taipei midnight.
        var (start, quota) = limits.Start(householdId);
        switch (start)
        {
            case RecognitionStart.InProgress:
                return Error(StatusCodes.Status429TooManyRequests, "recognition_in_progress");
            case RecognitionStart.Busy:
                return Error(StatusCodes.Status503ServiceUnavailable, "recognition_busy");
            case RecognitionStart.DailyLimitReached:
                return Error(StatusCodes.Status429TooManyRequests, "daily_limit_reached",
                    ("quota", JsonSerializer.SerializeToNode(quota, JsonSerializerOptions.Web)));
        }

        var started = Stopwatch.GetTimestamp();
        GeminiOutcome outcome;
        try
        {
            outcome = await client.Generate(recognition, media, context.RequestAborted);
        }
        finally
        {
            limits.Finish(householdId);
        }

        var items = outcome.Text is { } text ? RecognizedItems.FromAi(text, recognition) : null;
        var elapsed = (long)Stopwatch.GetElapsedTime(started).TotalMilliseconds;
        if (items is null)
        {
            var error = outcome.Error ?? "invalid_response";
            logger.LogWarning("AI recognition failed: source {Source}, error {Error}, {ElapsedMs} ms", recognition, error, elapsed);
            // Still counted, but a member removed while Gemini ran gets 403 rather than the AI error.
            if (!await IsMember(context, householdId, source))
                return Results.Forbid();
            return error == "timeout"
                ? Error(StatusCodes.Status504GatewayTimeout, "ai_timeout")
                : Error(StatusCodes.Status502BadGateway, "ai_failed");
        }

        logger.LogInformation("AI recognition finished: source {Source}, {ItemCount} items, {ElapsedMs} ms",
            recognition, items.Count, elapsed);
        return await Member(context, householdId, source, async (transaction, cancellationToken) =>
            Results.Text((await RecognizedItems.Response(transaction, householdId, recognition, items,
                InventorySuggestions.Today(clock), limits.Quota(householdId), cancellationToken)).ToJsonString(),
                "application/json"));
    }

    /// <summary>Reads and checks a recognition upload, or returns the contract error for it.</summary>
    private static async Task<((RecognitionSource Source, byte[] Media) Upload, IResult? Error)> ReadUpload(
        HttpContext context)
    {
        if (RecognitionUpload.Kind(context.Request) is not var (recognition, limit, check))
            return (default, Error(StatusCodes.Status415UnsupportedMediaType, "unsupported_media_type"));
        if (await RecognitionUpload.Read(context.Request, limit, context.RequestAborted) is not { } media)
            return (default, Error(StatusCodes.Status413PayloadTooLarge, "payload_too_large"));
        return check(media) switch
        {
            UploadCheck.Invalid => (default, Error(StatusCodes.Status400BadRequest, "invalid_request")),
            UploadCheck.AudioTooLong => (default, Error(StatusCodes.Status400BadRequest, "audio_too_long")),
            _ => ((recognition, media), null),
        };
    }

    /// <summary>Suggests locations, categories and dates for items read from a receipt QR code, without Gemini.</summary>
    private static Task<IResult> SuggestQr(HttpContext context, Guid householdId, NpgsqlDataSource source,
        RecognitionLimits limits, TimeProvider clock) =>
        MemberWithJson(context, householdId, source, MaxQrBytes, root =>
        {
            if (root is not { ValueKind: JsonValueKind.Object } ||
                !root.TryGetProperty("items", out var list) || list.ValueKind != JsonValueKind.Array ||
                list.GetArrayLength() is 0 or > RecognizedItems.MaxQrItems)
                return (Error(StatusCodes.Status400BadRequest, "invalid_request"), null);
            if (RecognizedItems.FromQr(list) is not { } items)
                return (Error(StatusCodes.Status422UnprocessableEntity, "qr_unreadable"), null);

            return (null, async (transaction, cancellationToken) =>
                Results.Text((await RecognizedItems.Response(transaction, householdId, RecognitionSource.Qr, items,
                    InventorySuggestions.Today(clock), limits.Quota(householdId), cancellationToken)).ToJsonString(),
                    "application/json"));
        });

    /// <summary>
    /// Saves a confirmed list in one transaction. Item errors are caught outside the household transaction, so a
    /// failing item never commits the others.
    /// </summary>
    private static async Task<IResult> SaveBatch(HttpContext context, Guid householdId, NpgsqlDataSource source,
        TimeProvider clock)
    {
        try
        {
            return await MemberWithJson(context, householdId, source, MaxBatchBytes, root =>
            {
                if (root is not { ValueKind: JsonValueKind.Object } ||
                    !Guid.TryParseExact(RecognizedItems.String(root, "requestId"), "D", out var requestId) ||
                    !root.TryGetProperty("items", out var list) || list.ValueKind != JsonValueKind.Array ||
                    list.GetArrayLength() is 0 or > InventoryBatch.MaxItems)
                    return (Error(StatusCodes.Status400BadRequest, "invalid_request"), null);

                var items = list.EnumerateArray().Select(InventoryBatch.Read).ToArray();
                if (Array.IndexOf(items, null) is var invalid and >= 0)
                    throw new BatchItemException(invalid);

                return (null, async (transaction, cancellationToken) =>
                {
                    var (result, created) = await InventoryBatch.Save(transaction, householdId, requestId, items!,
                        clock.GetUtcNow(), cancellationToken);
                    return result == BatchSaveResult.Conflict
                        ? Error(StatusCodes.Status409Conflict, "request_conflict")
                        : Results.Text(new JsonObject
                        {
                            ["requestId"] = requestId.ToString("D"),
                            ["createdInventoryItems"] = created,
                        }.ToJsonString(), "application/json",
                            statusCode: result == BatchSaveResult.Created ? StatusCodes.Status201Created : StatusCodes.Status200OK);
                });
            });
        }
        catch (BatchItemException failed)
        {
            return Error(StatusCodes.Status400BadRequest, "invalid_request", ("index", failed.Index));
        }
    }

    /// <summary>
    /// Handles a JSON request without holding a transaction or lock while the body arrives: membership is checked in
    /// one short transaction first, so 401 and 403 still win over every body error; the body is then read outside any
    /// transaction; and a second short transaction checks membership again before anything else, so a member removed
    /// meanwhile gets 403, not a body error, and nothing is written. Inside it <paramref name="check"/> validates the
    /// body and returns either an error or the database work, which runs in that same transaction. An exception
    /// thrown by either rolls the transaction back.
    /// </summary>
    private static async Task<IResult> MemberWithJson(HttpContext context, Guid householdId, NpgsqlDataSource source,
        int limit, Func<JsonElement, (IResult? Error, Func<NpgsqlTransaction, CancellationToken, Task<IResult>>? Work)> check)
    {
        if (!await IsMember(context, householdId, source))
            return Results.Forbid();

        var (body, error) = await ReadJson(context, limit, context.RequestAborted);
        using var document = body;
        return await Member(context, householdId, source, async (transaction, cancellationToken) =>
        {
            if (error is not null)
                return error;
            var (invalid, work) = check(document!.RootElement);
            return invalid ?? await work!(transaction, cancellationToken);
        });
    }

    /// <summary>Reads a JSON body of at most <paramref name="limit"/> bytes, or returns the contract error for it.</summary>
    private static async Task<(JsonDocument? Body, IResult? Error)> ReadJson(HttpContext context, int limit,
        CancellationToken cancellationToken)
    {
        if (RecognitionUpload.MediaType(context.Request) != "application/json")
            return (null, Error(StatusCodes.Status415UnsupportedMediaType, "unsupported_media_type"));
        if (await RecognitionUpload.Read(context.Request, limit, cancellationToken) is not { } bytes)
            return (null, Error(StatusCodes.Status413PayloadTooLarge, "payload_too_large"));

        try
        {
            return (JsonDocument.Parse(bytes), null);
        }
        catch (JsonException)
        {
            return (null, Error(StatusCodes.Status400BadRequest, "invalid_request"));
        }
    }

    /// <summary>A contract error: <c>{ code, message }</c> plus any <paramref name="extra"/> fields.</summary>
    private static IResult Error(int status, string code, params (string Name, JsonNode? Value)[] extra)
    {
        var body = new JsonObject { ["code"] = code, ["message"] = Messages[code] };
        foreach (var (name, value) in extra)
            body[name] = value;
        return Results.Text(body.ToJsonString(), "application/json", statusCode: status);
    }

    /// <summary>Whether the signed-in user is a member of the household, checked in a short transaction.</summary>
    private static Task<bool> IsMember(HttpContext context, Guid householdId, NpgsqlDataSource source) =>
        Member(context, householdId, source, (_, _) => Task.FromResult(true), () => false);

    /// <summary>Runs <paramref name="handle"/> in a short transaction holding the membership lock; non-members get 403.</summary>
    private static Task<IResult> Member(HttpContext context, Guid householdId, NpgsqlDataSource source,
        Func<NpgsqlTransaction, CancellationToken, Task<IResult>> handle) =>
        Member(context, householdId, source, handle, () => Results.Forbid());

    private static Task<T> Member<T>(HttpContext context, Guid householdId, NpgsqlDataSource source,
        Func<NpgsqlTransaction, CancellationToken, Task<T>> handle, Func<T> denied) =>
        HouseholdAccess.Run(source, new HouseholdActor(householdId, AppSessions.UserId(context.User)), handle,
            denied, context.RequestAborted);
}
