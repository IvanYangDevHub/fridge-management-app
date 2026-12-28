using System.Globalization;
using Microsoft.Extensions.Primitives;

namespace FreshDays;

/// <summary>
/// System admin API under <c>/api/admin</c>. Every route, unknown ones included, needs a session (401) and an
/// administrator (403) before anything else, so malformed IDs and parameters are only reported to administrators.
/// </summary>
internal static class AdminEndpoints
{
    public const int MaxPageSize = 50;

    public static void AddAdmin(this IServiceCollection services)
    {
        services.AddSingleton<AdminAccess>();
        services.AddSingleton<AdminQueries>();
        services.AddSingleton<AdminActions>();
    }

    public static void MapAdmin(this WebApplication app, bool phaseTwo)
    {
        if (!phaseTwo)
            return;

        var routes = app.MapGroup("/api/admin").RequireAuthorization();
        routes.AddEndpointFilter(async (context, next) =>
        {
            var http = context.HttpContext;
            http.Response.Headers.CacheControl = "no-store";
            var admins = http.RequestServices.GetRequiredService<AdminAccess>();
            return await admins.IsAdmin(AppSessions.UserId(http.User), http.RequestAborted)
                ? await next(context)
                : Results.Forbid();
        });

        routes.MapGet("/overview", async (HttpContext context, AdminQueries queries) =>
            Days(context.Request.Query["days"]) is { } days ? Results.Ok(await queries.Overview(days)) : Results.BadRequest());

        routes.MapGet("/users", async (HttpContext context, AdminQueries queries) =>
            Listing(context.Request.Query, out var query, out var page)
                ? Results.Ok(await queries.Users(query, page))
                : Results.BadRequest());

        routes.MapGet("/users/{userId}", async (string userId, AdminQueries queries) =>
            Guid.TryParse(userId, out var id) && await queries.User(id) is { } user ? Results.Ok(user) : Results.NotFound());

        routes.MapGet("/households", async (HttpContext context, AdminQueries queries) =>
            Listing(context.Request.Query, out var query, out var page)
                ? Results.Ok(await queries.Households(query, page))
                : Results.BadRequest());

        routes.MapGet("/households/{householdId}", async (string householdId, AdminQueries queries) =>
            Guid.TryParse(householdId, out var id) && await queries.Household(id) is { } household
                ? Results.Ok(household)
                : Results.NotFound());

        routes.MapGet("/audit-logs", async (HttpContext context, AdminQueries queries) =>
            Paging(context.Request.Query) is { } page ? Results.Ok(await queries.AuditLogs(page)) : Results.BadRequest());

        routes.MapPost("/users/{userId}/revoke-sessions", (string userId, HttpContext context, AdminActions actions) =>
            Act(userId, context, actions.RevokeSessions));
        routes.MapPost("/mcp-tokens/{tokenId}/revoke", (string tokenId, HttpContext context, AdminActions actions) =>
            Act(tokenId, context, actions.RevokeMcpToken));
        routes.MapPost("/oauth-grants/{grantId}/revoke", (string grantId, HttpContext context, AdminActions actions) =>
            Act(grantId, context, actions.RevokeOAuthGrant));
        routes.MapPost("/invitations/{invitationId}/revoke", (string invitationId, HttpContext context, AdminActions actions) =>
            Act(invitationId, context, actions.RevokeInvitation));

        routes.MapMethods("/{**path}", [HttpMethods.Get, HttpMethods.Post, HttpMethods.Put, HttpMethods.Patch, HttpMethods.Delete],
            () => Results.NotFound());
    }

    private static async Task<IResult> Act(string target, HttpContext context,
        Func<SessionUser, Guid, CancellationToken, Task<IResult>> action) =>
        Guid.TryParse(target, out var id)
            ? await action(AppSessions.User(context.User), id, context.RequestAborted)
            : Results.NotFound();

    /// <summary>The <c>days</c> window: 14 (the default) or 30; anything else is invalid.</summary>
    private static int? Days(StringValues value) => (value.Count, value.ToString()) switch
    {
        (0, _) or (_, "14") => 14,
        (_, "30") => 30,
        _ => null,
    };

    /// <summary>Reads <c>q</c>, <c>page</c> and <c>pageSize</c>; false when any of them is invalid.</summary>
    private static bool Listing(IQueryCollection query, out string? search, out AdminPage page)
    {
        var text = query["q"];
        search = text.ToString().Trim();
        if (search.Length == 0)
            search = null;
        page = Paging(query)!;
        return page is not null && text.Count <= 1 && search?.Contains('\0') != true;
    }

    /// <summary>Reads <c>page</c> (at least 1, default 1) and <c>pageSize</c> (1 to 50, default 20), or null.</summary>
    private static AdminPage? Paging(IQueryCollection query) =>
        Number(query["page"], 1, 1, int.MaxValue) is { } page && Number(query["pageSize"], 20, 1, MaxPageSize) is { } size
            ? new AdminPage(page, size)
            : null;

    private static int? Number(StringValues value, int fallback, int min, int max) =>
        value.Count == 0 ? fallback
        : value.Count == 1 && int.TryParse(value[0], NumberStyles.None, CultureInfo.InvariantCulture, out var number) &&
          number >= min && number <= max ? number
        : null;
}
