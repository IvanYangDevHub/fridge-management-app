using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Options;
using Npgsql;

namespace FreshDays;

internal sealed record SessionUser(Guid UserId, string Email, string DisplayName, string AvatarId)
{
    public static string InitialName(string email, string? name)
    {
        var value = name?.Trim();
        if (string.IsNullOrEmpty(value) || value.Contains('\0'))
            value = email.Split('@', 2)[0].Trim();
        if (value.Length == 0)
            return "User";
        return UnicodeText.Truncate(value, 40).TrimEnd();
    }
}

internal sealed class AppSessions(NpgsqlDataSource source, TimeProvider clock)
{
    public const string Scheme = "FreshDaysSession";
    public const string CookieName = "__Host-freshdays-session";
    private static readonly TimeSpan SessionLifetime = TimeSpan.FromDays(7);

    /// <summary>A signed-in user's activity is written at most once per this interval.</summary>
    public static readonly TimeSpan ActivityInterval = TimeSpan.FromMinutes(5);

    public static Guid UserId(ClaimsPrincipal principal) =>
        Guid.Parse(principal.FindFirstValue(ClaimTypes.NameIdentifier)!);

    public static SessionUser User(ClaimsPrincipal principal) =>
        new(UserId(principal), principal.FindFirstValue(ClaimTypes.Email)!,
            principal.FindFirstValue(ClaimTypes.Name)!, principal.FindFirstValue("avatarId")!);

    public async Task<SessionUser> Start(GoogleAccount account, HttpContext context)
    {
        var token = WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(32));
        var now = clock.GetUtcNow();
        await using var command = source.CreateCommand("""
            WITH account AS (
                INSERT INTO users (id, google_sub, email, google_email_authoritative, display_name, created_at, last_active_at)
                VALUES (@id, @sub, @email, @authoritative, @name, @now, @now)
                ON CONFLICT (google_sub) DO UPDATE
                SET email = EXCLUDED.email, google_email_authoritative = EXCLUDED.google_email_authoritative,
                    display_name = COALESCE(users.display_name, EXCLUDED.display_name),
                    last_active_at = GREATEST(users.last_active_at, EXCLUDED.last_active_at)
                RETURNING id, display_name, avatar_id
            ), expired AS (
                DELETE FROM app_sessions WHERE expires_at <= @now
            )
            INSERT INTO app_sessions (token_hash, user_id, expires_at)
            SELECT @hash, id, @expires FROM account
            RETURNING user_id, (SELECT display_name FROM account), (SELECT avatar_id FROM account);
            """);
        command.Parameters.AddWithValue("id", Guid.NewGuid());
        command.Parameters.AddWithValue("name", SessionUser.InitialName(account.Email, account.Name));
        command.Parameters.AddWithValue("sub", account.Subject);
        command.Parameters.AddWithValue("email", account.Email);
        command.Parameters.AddWithValue("authoritative", account.EmailAuthoritative);
        command.Parameters.AddWithValue("hash", Hash(token));
        command.Parameters.AddWithValue("now", now);
        command.Parameters.AddWithValue("expires", now + SessionLifetime);
        await using var reader = await command.ExecuteReaderAsync(context.RequestAborted);
        await reader.ReadAsync(context.RequestAborted);

        var options = CookieOptions();
        options.MaxAge = SessionLifetime;
        context.Response.Cookies.Append(CookieName, token, options);
        return new SessionUser(reader.GetGuid(0), account.Email, reader.GetString(1), reader.GetString(2));
    }

    /// <summary>
    /// Returns the user of a valid session and records their activity when the last record is older than
    /// <see cref="ActivityInterval"/>, so frequent requests do not write on every call.
    /// </summary>
    public async Task<SessionUser?> Read(string token, CancellationToken cancellationToken)
    {
        await using var command = source.CreateCommand("""
            WITH session AS (
                SELECT users.id, users.email, users.display_name, users.avatar_id
                FROM app_sessions JOIN users ON users.id = app_sessions.user_id
                WHERE token_hash = @hash AND expires_at > @now
            ), active AS (
                UPDATE users SET last_active_at = GREATEST(users.last_active_at, @now) FROM session
                WHERE users.id = session.id AND (users.last_active_at IS NULL OR users.last_active_at < @stale)
            )
            SELECT id, email, display_name, avatar_id FROM session;
            """);
        var now = clock.GetUtcNow();
        command.Parameters.AddWithValue("hash", Hash(token));
        command.Parameters.AddWithValue("now", now);
        command.Parameters.AddWithValue("stale", now - ActivityInterval);
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        return await reader.ReadAsync(cancellationToken)
            ? new SessionUser(reader.GetGuid(0), reader.GetString(1),
                reader.IsDBNull(2) ? SessionUser.InitialName(reader.GetString(1), null) : reader.GetString(2), reader.GetString(3))
            : null;
    }

    public async Task End(HttpContext context)
    {
        await using var command = source.CreateCommand("DELETE FROM app_sessions WHERE token_hash = @hash");
        command.Parameters.AddWithValue("hash", Hash(context.Request.Cookies[CookieName]!));
        await command.ExecuteNonQueryAsync(context.RequestAborted);
        ClearCookie(context);
    }

    public static void ClearCookie(HttpContext context) =>
        context.Response.Cookies.Delete(CookieName, CookieOptions());

    private static byte[] Hash(string token) => SHA256.HashData(Encoding.UTF8.GetBytes(token));

    private static CookieOptions CookieOptions() =>
        new() { Path = "/", Secure = true, HttpOnly = true, SameSite = SameSiteMode.Lax };
}

internal sealed class AppSessionHandler(
    IOptionsMonitor<AuthenticationSchemeOptions> options,
    ILoggerFactory logger,
    UrlEncoder encoder,
    AppSessions sessions) : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
{
    protected override async Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        if (!Request.Cookies.TryGetValue(AppSessions.CookieName, out var token))
            return AuthenticateResult.NoResult();

        if (!HttpMethods.IsGet(Request.Method) &&
            Request.Headers.TryGetValue("Sec-Fetch-Site", out var site) && site != "same-origin")
            return AuthenticateResult.Fail("Cross-origin session request.");

        var user = await sessions.Read(token, Context.RequestAborted);
        if (user is null)
            return AuthenticateResult.Fail("Invalid or expired session.");

        var identity = new ClaimsIdentity(
            [new(ClaimTypes.NameIdentifier, user.UserId.ToString()), new(ClaimTypes.Email, user.Email),
             new(ClaimTypes.Name, user.DisplayName), new("avatarId", user.AvatarId)],
            Scheme.Name);
        return AuthenticateResult.Success(new AuthenticationTicket(new ClaimsPrincipal(identity), Scheme.Name));
    }
}
