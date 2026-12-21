using System.Security.Claims;
using System.Text.Encodings.Web;
using Microsoft.AspNetCore.Authentication;
using Microsoft.Extensions.Options;

namespace FreshDays;

/// <summary>
/// Who an MCP request acts for. Every credential type (personal API tokens now, OAuth 2.0 access tokens later)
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

/// <summary>Turns a Bearer access token into an execution context, or null when it must be rejected.</summary>
internal interface IMcpAccessTokenResolver
{
    Task<McpExecutionContext?> Resolve(string token, CancellationToken cancellationToken);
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
        var context = await resolver.Resolve(header[BearerPrefix.Length..].Trim(), Context.RequestAborted);
        return context is null
            ? AuthenticateResult.Fail("Invalid, revoked or detached MCP access token.")
            : AuthenticateResult.Success(new AuthenticationTicket(context.ToPrincipal(Scheme.Name), Scheme.Name));
    }

    protected override Task HandleChallengeAsync(AuthenticationProperties properties)
    {
        Response.StatusCode = StatusCodes.Status401Unauthorized;
        Response.Headers.WWWAuthenticate = "Bearer realm=\"FreshDays MCP\"";
        return Task.CompletedTask;
    }
}
