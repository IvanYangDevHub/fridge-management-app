using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Mvc;
using Npgsql;

namespace FreshDays;

internal static class AuthEndpoints
{
    public static void AddAppSessions(this IServiceCollection services)
    {
        services.AddSingleton(TimeProvider.System);
        services.AddSingleton<AppSessions>();
        services.AddSingleton<GoogleIdentity>();
        services.AddSingleton<LegacyClaim>();
        services.AddHttpClient("GoogleIdentity");
        services.AddAuthentication(AppSessions.Scheme)
            .AddScheme<AuthenticationSchemeOptions, AppSessionHandler>(AppSessions.Scheme, _ => { });
        services.AddAuthorization();
    }

    public static void MapAppSessions(this WebApplication app, bool phaseTwo)
    {
        var routes = app.MapGroup("/api/auth");
        routes.AddEndpointFilter(async (context, next) =>
        {
            context.HttpContext.Response.Headers.CacheControl = "no-store";
            return await next(context);
        });

        if (!phaseTwo)
        {
            routes.MapGet("/config", () => Results.Ok(new { mode = "phase-one" }));
            return;
        }

        var clientId = app.Configuration["Auth:GoogleClientId"];
        if (string.IsNullOrWhiteSpace(clientId))
            throw new InvalidOperationException("Auth__GoogleClientId is required in phase two.");

        routes.MapGet("/config", () => Results.Ok(new { mode = "phase-two", googleClientId = clientId }));
        routes.MapPost("/google",
            [RequestSizeLimit(16_384)] async (GoogleCredential request, HttpContext context, GoogleIdentity google, AppSessions sessions,
                LegacyClaim legacy, AdminAccess admins) =>
            {
                var account = await google.Verify(request.Credential);
                if (account is null)
                    return Results.Unauthorized();

                var user = await sessions.Start(account, context);
                return Results.Ok(await Describe(user, context, legacy, admins));
            });

        routes.MapGet("/session", async (HttpContext context, LegacyClaim legacy, AdminAccess admins) =>
            Results.Ok(await Describe(AppSessions.User(context.User), context, legacy, admins)))
            .RequireAuthorization();

        routes.MapPut("/profile", [RequestSizeLimit(4_096)] async (Profile request, HttpContext context, NpgsqlDataSource source) =>
        {
            var displayName = request.DisplayName?.Trim();
            if (string.IsNullOrEmpty(displayName) || UnicodeText.Exceeds(displayName, 40) || displayName.Contains('\0') ||
                request.AvatarId is not ("onigiri" or "milk" or "egg" or "tomato" or "cabbage"))
                return Results.BadRequest();

            var id = AppSessions.UserId(context.User);
            using var command = source.CreateCommand("""
                UPDATE users SET display_name = @name, avatar_id = @avatar WHERE id = @id RETURNING email;
                """);
            command.Parameters.AddWithValue("id", id);
            command.Parameters.AddWithValue("name", displayName);
            command.Parameters.AddWithValue("avatar", request.AvatarId);
            var email = await command.ExecuteScalarAsync(context.RequestAborted);
            return email is null ? Results.Unauthorized() : Results.Ok(new { id, email, displayName, request.AvatarId });
        }).RequireAuthorization();

        routes.MapPost("/logout", async (HttpContext context, AppSessions sessions) =>
        {
            await sessions.End(context);
            return Results.NoContent();
        }).RequireAuthorization();

        routes.MapDelete("/account", async (bool? confirm, HttpContext context, NpgsqlDataSource source) =>
        {
            if (confirm != true)
                return Results.BadRequest();
            if (!await AccountDeletion.Delete(source, AppSessions.UserId(context.User), context.RequestAborted))
                return Results.Conflict();

            AppSessions.ClearCookie(context);
            return Results.NoContent();
        }).RequireAuthorization();

        app.MapPost("/api/households/legacy/claim", async (HttpContext context, LegacyClaim legacy) =>
        {
            var result = await legacy.Claim(AppSessions.UserId(context.User), context.RequestAborted);
            if (!result.Authorized)
                return Results.Forbid();
            if (!result.Claimed)
                return Results.Conflict();

            var householdId = PostgresStore.LegacyHouseholdId;
            return Results.Created($"/api/households/{householdId}", new { householdId });
        }).RequireAuthorization();
    }

    private static async Task<object> Describe(SessionUser user, HttpContext context, LegacyClaim legacy, AdminAccess admins) =>
        new { user.UserId, user.Email, user.DisplayName, user.AvatarId,
            CanClaimLegacy = await legacy.IsAvailable(user.UserId, context.RequestAborted),
            IsAdmin = await admins.IsAdmin(user.UserId, context.RequestAborted) };

    private sealed record Profile(string? DisplayName, string? AvatarId);
    private sealed record GoogleCredential(string? Credential);
}
