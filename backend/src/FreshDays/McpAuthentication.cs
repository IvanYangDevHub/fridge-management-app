using System.Security.Claims;
using System.Text.Encodings.Web;
using Microsoft.AspNetCore.Authentication;
using Microsoft.Extensions.Options;

namespace FreshDays;

/// <summary>
/// Who an MCP request acts for. Every credential type (personal API tokens and OAuth 2.0 access tokens)
/// resolves to this context, so MCP tools never depend on how the caller authenticated.
/// </summary>
internal sealed record McpExecutionContext(Guid UserId, Guid HouseholdId, IReadOnlySet<string> Scopes)
{
    public const string HouseholdClaim = "freshdays:household_id";
    public const string ScopeClaim = "scope";

    /// <summary>Daily inventory and shopping operations in the bound household.</summary>
    public const string HouseholdScope = "household:daily";

    public HouseholdActor Actor => new(HouseholdId, UserId);

    public ClaimsPrincipal ToPrincipal(string authenticationType) => new(new ClaimsIdentity(
        [
            new Claim(ClaimTypes.NameIdentifier, UserId.ToString()),
            new Claim(HouseholdClaim, HouseholdId.ToString()),
            .. Scopes.Select(scope => new Claim(ScopeClaim, scope)),
        ], authenticationType));

    public static McpExecutionContext From(ClaimsPrincipal principal) => new(
        Guid.Parse(principal.FindFirstValue(ClaimTypes.NameIdentifier)!),
        Guid.Parse(principal.FindFirstValue(HouseholdClaim)!),
        principal.FindAll(ScopeClaim).Select(claim => claim.Value).ToHashSet());
}

/// <summary>
/// Turns a Bearer access token presented to the MCP endpoint <paramref name="resource"/> (as seen by this request) into
/// an execution context, or null when it must be rejected.
/// </summary>
internal interface IMcpAccessTokenResolver
{
    Task<McpExecutionContext?> Resolve(string token, string resource, CancellationToken cancellationToken);
}

/// <summary>
/// Dispatches a Bearer credential by its prefix: personal API tokens and OAuth access tokens resolve to the same
/// execution context; anything else is rejected without a database lookup. Only OAuth access tokens are bound to a
/// resource; personal API tokens work wherever the MCP endpoint is reached.
/// </summary>
internal sealed class McpCredentials(PersonalApiTokens personal, OAuthServer oauth) : IMcpAccessTokenResolver
{
    public Task<McpExecutionContext?> Resolve(string token, string resource, CancellationToken cancellationToken) =>
        token.StartsWith(PersonalApiTokens.TokenPrefix, StringComparison.Ordinal) ? personal.Resolve(token, cancellationToken)
        : token.StartsWith(OAuthServer.AccessTokenPrefix, StringComparison.Ordinal) ? oauth.Resolve(token, resource, cancellationToken)
        : Task.FromResult<McpExecutionContext?>(null);
}

/// <summary>Authenticates <c>Authorization: Bearer</c> requests to /mcp. Session cookies are never consulted.</summary>
internal sealed class McpBearerHandler(
    IOptionsMonitor<AuthenticationSchemeOptions> options,
    ILoggerFactory logger,
    UrlEncoder encoder,
    IMcpAccessTokenResolver resolver) : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
{
    public const string SchemeName = "FreshDaysMcpBearer";
    private const string BearerPrefix = "Bearer ";

    protected override async Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        var header = Request.Headers.Authorization.ToString();
        if (!header.StartsWith(BearerPrefix, StringComparison.OrdinalIgnoreCase))
            return AuthenticateResult.NoResult();

        // The failure message is logged; it must never include the token.
        var context = await resolver.Resolve(header[BearerPrefix.Length..].Trim(), PublicOrigin.McpResource(Request),
            Context.RequestAborted);
        return context is null
            ? AuthenticateResult.Fail("Invalid, revoked or detached MCP access token.")
            : AuthenticateResult.Success(new AuthenticationTicket(context.ToPrincipal(Scheme.Name), Scheme.Name));
    }

    protected override Task HandleChallengeAsync(AuthenticationProperties properties)
    {
        Response.StatusCode = StatusCodes.Status401Unauthorized;
        // RFC 9728: point clients at the protected resource metadata so they can discover the authorization server.
        Response.Headers.WWWAuthenticate =
            $"Bearer realm=\"FreshDays MCP\", resource_metadata=\"{PublicOrigin.Of(Request)}{OAuthEndpoints.ProtectedResourcePath}\"";
        return Task.CompletedTask;
    }
}
