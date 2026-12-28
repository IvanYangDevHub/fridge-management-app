using System.Text.Json;
using Microsoft.AspNetCore.Mvc;
using Npgsql;

namespace FreshDays;

internal static class InventoryEndpoints
{
    public static void MapInventory(this RouteGroupBuilder routes)
    {
        var inventory = routes.MapGroup("/{householdId:guid}/inventory");
        inventory.MapGet("", (HttpContext context, Guid householdId, NpgsqlDataSource source, TimeProvider clock) =>
            WithMembership(context, householdId, source, clock, async store =>
                Results.Text(await store.Read(), "application/json")));
        inventory.MapDelete("/item", (HttpContext context, Guid householdId, NpgsqlDataSource source, TimeProvider clock,
            string id, long version) =>
            WithMembership(context, householdId, source, clock, async store =>
            {
                if (!HouseholdAccess.ValidId(id) || version <= 0)
                    return Results.BadRequest();

                return await store.Delete(id, version) ? Results.NoContent() : Results.Conflict();
            }));
        inventory.MapPut("/item", [RequestSizeLimit(1_048_576)] (HttpContext context, Guid householdId, NpgsqlDataSource source,
            TimeProvider clock, string id) =>
            Update(context, householdId, source, clock, id));
        inventory.MapPost("/suggestions", [RequestSizeLimit(65_536)] (HttpContext context, Guid householdId, NpgsqlDataSource source,
            TimeProvider clock) =>
            WithMembership(context, householdId, source, clock, async store =>
                await ReadSuggestionRequest(context, clock) is { } request
                    ? Results.Text(InventorySuggestions.ToJson(await store.Suggest(request.Names, request.BaseDate)).ToJsonString(),
                        "application/json")
                    : Results.BadRequest()));
        inventory.MapPost("", [RequestSizeLimit(1_048_576)] (HttpContext context, Guid householdId, NpgsqlDataSource source,
            TimeProvider clock) =>
            WithMembership(context, householdId, source, clock, async store =>
            {
                var payload = await ReadPayload(context, store);
                if (payload.Error is not null)
                    return payload.Error;

                var item = await store.Create(payload.Body);
                return Results.Text(item, "application/json", statusCode: StatusCodes.Status201Created);
            }));
    }

    private static Task<IResult> Update(HttpContext context, Guid householdId, NpgsqlDataSource source, TimeProvider clock,
        string id) =>
        WithMembership(context, householdId, source, clock, async store =>
        {
            if (!HouseholdAccess.ValidId(id))
                return Results.BadRequest();

            var payload = await ReadPayload(context, store);
            if (payload.Error is not null)
                return payload.Error;

            if (!payload.Body.TryGetProperty("version", out var value) || value.ValueKind != JsonValueKind.Number ||
                !value.TryGetInt64(out var version) || version <= 0)
                return Results.BadRequest();

            var item = await store.Update(id, version, payload.Body);
            return item is null ? Results.Conflict() : Results.Text(item, "application/json");
        });

    private static Task<IResult> WithMembership(HttpContext context, Guid householdId, NpgsqlDataSource source,
        TimeProvider clock, Func<InventoryStore, Task<IResult>> handle) =>
        HouseholdAccess.Run(source, new HouseholdActor(householdId, AppSessions.UserId(context.User)),
            (transaction, cancellationToken) =>
                handle(new InventoryStore(transaction, householdId, clock.GetUtcNow(), cancellationToken)),
            () => Results.Forbid(), context.RequestAborted);

    /// <summary>Reads <c>{ "names": [...], "baseDate"?: "yyyy-MM-dd" }</c>, or null when it is invalid.</summary>
    private static async Task<(string[] Names, DateOnly BaseDate)?> ReadSuggestionRequest(HttpContext context, TimeProvider clock)
    {
        try
        {
            using var document = await JsonDocument.ParseAsync(context.Request.Body, cancellationToken: context.RequestAborted);
            var body = document.RootElement;
            if (body.ValueKind != JsonValueKind.Object || !body.TryGetProperty("names", out var list) ||
                list.ValueKind != JsonValueKind.Array || list.EnumerateArray().Any(name => name.ValueKind != JsonValueKind.String))
                return null;

            var names = list.EnumerateArray().Select(name => name.GetString()!).ToArray();
            var date = body.TryGetProperty("baseDate", out var value) ? value.GetString() : null;
            return InventorySuggestions.Problem(names) is null && InventorySuggestions.TryBaseDate(date, clock, out var baseDate)
                ? (names, baseDate) : null;
        }
        catch (Exception error) when (error is JsonException or InvalidOperationException)
        {
            return null;
        }
    }

    private static async Task<(JsonElement Body, IResult? Error)> ReadPayload(HttpContext context, InventoryStore store)
    {
        if (context.Request.ContentLength > 1_048_576)
            return (default, Results.StatusCode(StatusCodes.Status413PayloadTooLarge));

        try
        {
            using var document = await JsonDocument.ParseAsync(context.Request.Body, cancellationToken: context.RequestAborted);
            var item = document.RootElement;
            if (item.ValueKind != JsonValueKind.Object || await store.Problem(item) is not null)
                return (default, Results.BadRequest());

            return (item.Clone(), null);
        }
        catch (JsonException)
        {
            return (default, Results.BadRequest());
        }
    }
}