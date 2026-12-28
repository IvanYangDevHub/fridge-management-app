using System.Text.Json;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.WebUtilities;
using Npgsql;

namespace FreshDays;

internal static class ShoppingEndpoints
{
    public static void MapShopping(this RouteGroupBuilder households)
    {
        var routes = households.MapGroup("/{householdId:guid}/shopping");
        routes.MapGet("", Read);
        routes.MapPost("", [RequestSizeLimit(4_096)] (Guid householdId, NewShoppingItem item, HttpContext context, NpgsqlDataSource source,
            TimeProvider clock) =>
            WithMembership(householdId, context, source, async (transaction, cancellationToken) =>
            {
                if (!ShoppingStore.ValidName(item.Name) || item.Completed is null)
                    return Results.BadRequest();

                var id = Guid.NewGuid().ToString();
                var created = await ShoppingStore.Add(transaction, householdId, id, item.Name!,
                    item.Completed.Value, clock.GetUtcNow(), cancellationToken);
                context.Response.Headers.Location = QueryHelpers.AddQueryString($"{context.Request.PathBase}/api/households/{householdId}/shopping/item", "id", id);
                return Results.Text(created, "application/json", statusCode: StatusCodes.Status201Created);
            }));

        routes.MapPut("/item", [RequestSizeLimit(4_096)] (Guid householdId, string id, ShoppingChange change, HttpContext context,
            NpgsqlDataSource source, TimeProvider clock) =>
            WithMembership(householdId, context, source, async (transaction, cancellationToken) =>
            {
                if (!HouseholdAccess.ValidId(id) || !ShoppingStore.ValidName(change.Name) || change.Completed is null || change.Version <= 0)
                    return Results.BadRequest();

                var changed = await ShoppingStore.Update(transaction, householdId, id, change.Name!,
                    change.Completed.Value, change.Version, clock.GetUtcNow(), cancellationToken);
                return changed is null ? Results.Conflict() : Results.Text(changed, "application/json");
            }));

        routes.MapPost("/convert-to-inventory", Convert);

        routes.MapDelete("/item", (Guid householdId, string id, long version, HttpContext context, NpgsqlDataSource source,
            TimeProvider clock) =>
            WithMembership(householdId, context, source, async (transaction, cancellationToken) =>
            {
                if (!HouseholdAccess.ValidId(id) || version <= 0)
                    return Results.BadRequest();

                return await ShoppingStore.Delete(transaction, householdId, id, version, clock.GetUtcNow(), cancellationToken)
                    ? Results.NoContent() : Results.Conflict();
            }));
    }

    [RequestSizeLimit(1_048_576)]
    private static async Task<IResult> Convert(Guid householdId, HttpContext context, NpgsqlDataSource source, TimeProvider clock)
    {
        // Errors are caught outside the household transaction so a failure never commits a partial conversion.
        try
        {
            return await WithMembership(householdId, context, source, async (transaction, cancellationToken) =>
                await ReadConversion(context) is { } items
                    ? Results.Text((await ShoppingConversion.Convert(transaction, householdId, items, clock.GetUtcNow(),
                        suggestMissing: false, cancellationToken)).ToJsonString(), "application/json")
                    : Results.BadRequest());
        }
        catch (ShoppingConversionConflict conflict)
        {
            return Results.Json(new { shoppingItemIds = conflict.ShoppingItemIds }, statusCode: StatusCodes.Status409Conflict);
        }
        catch (HouseholdDataException)
        {
            return Results.BadRequest();
        }
    }

    /// <summary>Reads <c>{ "items": [...] }</c> with correctly typed fields, or null when it is malformed.</summary>
    private static async Task<ShoppingConversionItem[]?> ReadConversion(HttpContext context)
    {
        try
        {
            using var document = await JsonDocument.ParseAsync(context.Request.Body, cancellationToken: context.RequestAborted);
            var body = document.RootElement;
            if (body.ValueKind != JsonValueKind.Object || !body.TryGetProperty("items", out var items) ||
                items.ValueKind != JsonValueKind.Array)
                return null;

            return items.EnumerateArray().Select(item => new ShoppingConversionItem(
                Text(item, "shoppingItemId"),
                item.GetProperty("shoppingItemVersion").TryGetInt64(out var version) ? version : 0,
                Text(item, "name"),
                item.TryGetProperty("quantity", out var quantity) ? quantity.GetDouble() : null,
                Text(item, "unit"),
                Text(item, "location"),
                Text(item, "category"),
                item.TryGetProperty("expiresAt", out var expiresAt) ? expiresAt.GetString() : null,
                ExpiresAtGiven: true)).ToArray();
        }
        catch (Exception error) when (error is JsonException or InvalidOperationException or KeyNotFoundException)
        {
            return null;
        }
    }

    /// <summary>An optional string field; a present non-string value (null included) is malformed.</summary>
    private static string? Text(JsonElement item, string field) =>
        !item.TryGetProperty(field, out var value) ? null
        : value.ValueKind == JsonValueKind.String ? value.GetString()
        : throw new InvalidOperationException($"{field} must be a string.");

    private static Task<IResult> Read(Guid householdId, HttpContext context, NpgsqlDataSource source) =>
        WithMembership(householdId, context, source, async (transaction, cancellationToken) =>
            Results.Text(await ShoppingStore.Read(transaction, householdId, cancellationToken), "application/json"));

    private static Task<IResult> WithMembership(Guid householdId, HttpContext context, NpgsqlDataSource source,
        Func<NpgsqlTransaction, CancellationToken, Task<IResult>> action) =>
        HouseholdAccess.Run(source, new HouseholdActor(householdId, AppSessions.UserId(context.User)), action,
            () => Results.Forbid(), context.RequestAborted);

    private sealed record NewShoppingItem(string? Name, bool? Completed);
    private sealed record ShoppingChange(string? Name, bool? Completed, long Version);
}
