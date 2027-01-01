using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using Npgsql;

namespace FreshDays;

/// <summary>
/// Receipt photo and voice recognition, QR item suggestions and batch saving under
/// <c>/api/households/{householdId}/inventory</c>, with the same access rules as the inventory itself: membership is
/// checked before anything else, so 401 and 403 win over every other error.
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
        inventory.MapPost("/recognition/qr", (HttpContext context, Guid householdId, NpgsqlDataSource source,
            RecognitionLimits limits, TimeProvider clock) =>
            Member(context, householdId, source, async (transaction, cancellationToken) =>
            {
                var (body, error) = await ReadJson(context, MaxQrBytes, cancellationToken);
                if (error is not null)
                    return error;

                using var document = body!;
                if (document.RootElement is not { ValueKind: JsonValueKind.Object } root ||
                    !root.TryGetProperty("items", out var list) || list.ValueKind != JsonValueKind.Array ||
                    list.GetArrayLength() is 0 or > RecognizedItems.MaxQrItems)
                    return Error(StatusCodes.Status400BadRequest, "invalid_request");
                if (RecognizedItems.FromQr(list) is not { } items)
                    return Error(StatusCodes.Status422UnprocessableEntity, "qr_unreadable");

                return Results.Text((await RecognizedItems.Response(transaction, householdId, RecognitionSource.Qr, items,
                    InventorySuggestions.Today(clock), limits.Quota(householdId), cancellationToken)).ToJsonString(),
                    "application/json");
            }));
        inventory.MapPost("/batch", SaveBatch);
    }

    /// <summary>
    /// Recognizes a JPEG photo or a WAV recording sent as the raw body. Membership is checked in one short
    /// transaction, Gemini is called with no transaction or lock held, and membership is checked again, in a second
    /// short transaction that also looks up suggestions, before anything is returned. A recognition is counted just
    /// before it is sent to Gemini, whatever happens next.
    /// </summary>
    private static async Task<IResult> Recognize(HttpContext context, Guid householdId, NpgsqlDataSource source,
        GeminiSettings gemini, GeminiClient client, RecognitionLimits limits, TimeProvider clock,
        ILogger<GeminiClient> logger)
    {
        var actor = new HouseholdActor(householdId, AppSessions.UserId(context.User));
        if (!await HouseholdAccess.Run(source, actor, (_, _) => Task.FromResult(true), () => false, context.RequestAborted))
            return Results.Forbid();
        if (!gemini.Available)
            return Error(StatusCodes.Status503ServiceUnavailable, "ai_unavailable");

        if (RecognitionUpload.Kind(context.Request) is not var (recognition, limit, check))
            return Error(StatusCodes.Status415UnsupportedMediaType, "unsupported_media_type");
        if (await RecognitionUpload.Read(context.Request, limit, context.RequestAborted) is not { } media)
            return Error(StatusCodes.Status413PayloadTooLarge, "payload_too_large");
        switch (check(media))
        {
            case UploadCheck.Invalid:
                return Error(StatusCodes.Status400BadRequest, "invalid_request");
            case UploadCheck.AudioTooLong:
                return Error(StatusCodes.Status400BadRequest, "audio_too_long");
        }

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
            return error == "timeout"
                ? Error(StatusCodes.Status504GatewayTimeout, "ai_timeout")
                : Error(StatusCodes.Status502BadGateway, "ai_failed");
        }

        logger.LogInformation("AI recognition finished: source {Source}, {ItemCount} items, {ElapsedMs} ms",
            recognition, items.Count, elapsed);
        return await HouseholdAccess.Run(source, actor, async (transaction, cancellationToken) =>
                Results.Text((await RecognizedItems.Response(transaction, householdId, recognition, items,
                    InventorySuggestions.Today(clock), quota, cancellationToken)).ToJsonString(), "application/json"),
            () => Results.Forbid(), context.RequestAborted);
    }

    /// <summary>
    /// Saves a confirmed list in one transaction. Item errors are caught outside the household transaction, so a
    /// failing item never commits the others.
    /// </summary>
    private static async Task<IResult> SaveBatch(HttpContext context, Guid householdId, NpgsqlDataSource source,
        TimeProvider clock)
    {
        try
        {
            return await Member(context, householdId, source, async (transaction, cancellationToken) =>
            {
                var (body, error) = await ReadJson(context, MaxBatchBytes, cancellationToken);
                if (error is not null)
                    return error;

                using var document = body!;
                if (document.RootElement is not { ValueKind: JsonValueKind.Object } root ||
                    !Guid.TryParseExact(RecognizedItems.String(root, "requestId"), "D", out var requestId) ||
                    !root.TryGetProperty("items", out var list) || list.ValueKind != JsonValueKind.Array ||
                    list.GetArrayLength() is 0 or > InventoryBatch.MaxItems)
                    return Error(StatusCodes.Status400BadRequest, "invalid_request");

                var items = list.EnumerateArray().Select(InventoryBatch.Read).ToArray();
                if (Array.IndexOf(items, null) is var invalid and >= 0)
                    throw new BatchItemException(invalid);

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
        }
        catch (BatchItemException failed)
        {
            return Error(StatusCodes.Status400BadRequest, "invalid_request", ("index", failed.Index));
        }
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

    /// <summary>Runs <paramref name="handle"/> in a short transaction holding the membership lock; non-members get 403.</summary>
    private static Task<IResult> Member(HttpContext context, Guid householdId, NpgsqlDataSource source,
        Func<NpgsqlTransaction, CancellationToken, Task<IResult>> handle) =>
        HouseholdAccess.Run(source, new HouseholdActor(householdId, AppSessions.UserId(context.User)), handle,
            () => Results.Forbid(), context.RequestAborted);
}
