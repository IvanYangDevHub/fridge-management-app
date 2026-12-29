using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.WebUtilities;
using Npgsql;

namespace FreshDays;

/// <summary>The public origin clients use to reach the app, which is also the OAuth issuer.</summary>
internal static class PublicOrigin
{
    /// <summary>
    /// Caddy forwards the original Host and sets <c>X-Forwarded-Proto</c>; only an exact <c>https</c> or <c>http</c>
    /// (the first of a comma-separated list) is trusted, otherwise the request's own scheme is used.
    /// </summary>
    public static string Of(HttpRequest request)
    {
        var forwarded = request.Headers["X-Forwarded-Proto"].ToString().Split(',')[0].Trim();
        return $"{(forwarded is "https" or "http" ? forwarded : request.Scheme)}://{request.Host}";
    }

    public static string McpResource(HttpRequest request) => Of(request) + McpTokenEndpoints.McpEndpoint;
}

/// <summary>
/// The embedded OAuth 2.0 authorization server for MCP clients: discovery metadata (RFC 9728, RFC 8414), dynamic client
/// registration (RFC 7591), the token endpoint with PKCE (RFC 7636), revocation (RFC 7009), the session-authenticated
/// API behind the SPA consent page at <c>/oauth/authorize</c>, and per-household grant management.
/// </summary>
internal static partial class OAuthEndpoints
{
    public const string ProtectedResourcePath = "/.well-known/oauth-protected-resource";
    public const string AuthorizationServerPath = "/.well-known/oauth-authorization-server";
    public const string DefaultClientName = "MCP Client";
    public const int MaxClientNameLength = 100;
    public const int MaxRedirectUris = 10;
    public const int MaxRequestBytes = 16_384;
    private static readonly string[] Scopes = [OAuthServer.McpScope];
    private static readonly string[] GrantTypes = ["authorization_code", "refresh_token"];
    private static readonly string[] ResponseTypes = ["code"];
    private static readonly HashSet<string> LoopbackHosts = ["127.0.0.1", "localhost", "[::1]"];
    private static readonly JsonSerializerOptions SnakeCase = new() { PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower };

    public static void MapOAuth(this WebApplication app, bool phaseTwo)
    {
        if (!phaseTwo)
            return;

        app.MapGet(ProtectedResourcePath, ProtectedResource);
        app.MapGet(ProtectedResourcePath + McpTokenEndpoints.McpEndpoint, ProtectedResource);
        app.MapGet(AuthorizationServerPath, (HttpContext context) =>
        {
            var origin = PublicOrigin.Of(context.Request);
            return Results.Json(new
            {
                issuer = origin,
                authorization_endpoint = $"{origin}/oauth/authorize",
                token_endpoint = $"{origin}/oauth/token",
                registration_endpoint = $"{origin}/oauth/register",
                revocation_endpoint = $"{origin}/oauth/revoke",
                response_types_supported = ResponseTypes,
                grant_types_supported = GrantTypes,
                code_challenge_methods_supported = new[] { "S256" },
                token_endpoint_auth_methods_supported = new[] { "none", "client_secret_post" },
                revocation_endpoint_auth_methods_supported = new[] { "none", "client_secret_post" },
                scopes_supported = Scopes,
            });
        });

        var oauth = app.MapGroup("/oauth");
        oauth.AddEndpointFilter(async (context, next) =>
        {
            context.HttpContext.Response.Headers.CacheControl = "no-store";
            context.HttpContext.Response.Headers.Pragma = "no-cache";
            try
            {
                return await next(context);
            }
            catch (OAuthException error)
            {
                return Results.Json(new { error = error.Error, error_description = error.Message }, statusCode: error.Status);
            }
        });
        oauth.MapPost("/register", Register).WithMetadata(new RequestSizeLimitAttribute(MaxRequestBytes));
        oauth.MapPost("/token", Token).WithMetadata(new RequestSizeLimitAttribute(MaxRequestBytes));
        oauth.MapPost("/revoke", async (HttpContext context, OAuthServer server) =>
        {
            var form = await Form(context);
            var token = Required(form, "token");
            var caller = await RevocationCaller(form, server, context.RequestAborted);
            await server.Revoke(token, caller?.ClientId, context.RequestAborted);
            return Results.Ok();
        }).WithMetadata(new RequestSizeLimitAttribute(MaxRequestBytes));

        var authorize = app.MapGroup("/api/oauth/authorize");
        authorize.AddEndpointFilter(async (context, next) =>
        {
            context.HttpContext.Response.Headers.CacheControl = "no-store";
            try
            {
                return await next(context);
            }
            catch (OAuthException error)
            {
                return Results.BadRequest(new { error = error.Error, errorDescription = error.Message, redirectTo = error.RedirectTo });
            }
        });
        authorize.MapGet("/context", Context);
        authorize.MapPost("/decision", Decide).RequireAuthorization()
            .WithMetadata(new RequestSizeLimitAttribute(MaxRequestBytes));
    }

    /// <summary>Lists and revokes the caller's own OAuth grants in one household, under the session-authenticated group.</summary>
    public static void MapOAuthGrants(this RouteGroupBuilder households)
    {
        var routes = households.MapGroup("/{householdId:guid}/oauth-grants");

        routes.MapGet("", (Guid householdId, HttpContext context, NpgsqlDataSource source, TimeProvider clock) =>
            McpTokenEndpoints.AsMember(householdId, context, source, async (transaction, actor, cancellationToken) =>
                Results.Ok(await OAuthServer.ListGrants(transaction, actor, clock.GetUtcNow(), cancellationToken))));

        routes.MapDelete("/{grantId:guid}", (Guid householdId, Guid grantId, HttpContext context, NpgsqlDataSource source,
            TimeProvider clock) =>
            McpTokenEndpoints.AsMember(householdId, context, source, async (transaction, actor, cancellationToken) =>
                await OAuthServer.RevokeGrant(transaction, actor, grantId, clock.GetUtcNow(), cancellationToken)
                    ? Results.NoContent() : Results.NotFound()));
    }

    private static IResult ProtectedResource(HttpContext context) => Results.Json(new
    {
        resource = PublicOrigin.McpResource(context.Request),
        authorization_servers = new[] { PublicOrigin.Of(context.Request) },
        scopes_supported = Scopes,
        bearer_methods_supported = new[] { "header" },
    });

    private static async Task<IResult> Register(HttpContext context, OAuthServer server)
    {
        ClientMetadata? metadata;
        try
        {
            metadata = await JsonSerializer.DeserializeAsync<ClientMetadata>(context.Request.Body, SnakeCase,
                context.RequestAborted);
        }
        catch (JsonException)
        {
            throw InvalidMetadata("The request body must be a JSON object of client metadata.");
        }

        var redirectUris = metadata?.RedirectUris;
        if (redirectUris is not { Length: > 0 and <= MaxRedirectUris } || !redirectUris.All(SafeRedirectUri))
            throw new OAuthException("invalid_redirect_uri",
                $"redirect_uris needs 1 to {MaxRedirectUris} absolute https or loopback http URIs without fragments or code, error, or state parameters.");

        var name = metadata!.ClientName?.Trim() ?? DefaultClientName;
        if (name.Length is 0 or > MaxClientNameLength || name.Any(char.IsControl))
            throw InvalidMetadata($"client_name must be 1 to {MaxClientNameLength} characters without control characters.");
        var method = metadata.TokenEndpointAuthMethod ?? "none";
        if (method is not ("none" or "client_secret_post"))
            throw InvalidMetadata("token_endpoint_auth_method must be none or client_secret_post.");
        if (metadata.GrantTypes?.Except(GrantTypes).Any() == true)
            throw InvalidMetadata("grant_types may only contain authorization_code and refresh_token.");
        if (metadata.ResponseTypes is { } responseTypes && !responseTypes.SequenceEqual(ResponseTypes))
            throw InvalidMetadata("response_types must be [\"code\"].");

        var registered = await server.Register(name, Array.ConvertAll(redirectUris, uri => uri!), method == "client_secret_post", context.RequestAborted)
            ?? throw new OAuthException("temporarily_unavailable", "Too many client registrations; try again later.",
                StatusCodes.Status429TooManyRequests);
        var (client, issuedAt, secret) = registered;
        var response = new Dictionary<string, object>
        {
            ["client_id"] = client.ClientId,
            ["client_id_issued_at"] = issuedAt.ToUnixTimeSeconds(),
            ["client_name"] = client.ClientName,
            ["redirect_uris"] = client.RedirectUris,
            ["token_endpoint_auth_method"] = method,
            ["grant_types"] = GrantTypes,
            ["response_types"] = ResponseTypes,
        };
        if (secret is not null)
        {
            response["client_secret"] = secret;
            response["client_secret_expires_at"] = 0;
        }
        return Results.Json(response, statusCode: StatusCodes.Status201Created);
    }

    private static async Task<IResult> Token(HttpContext context, OAuthServer server)
    {
        var form = await Form(context);
        var grantType = Required(form, "grant_type");
        if (!GrantTypes.Contains(grantType))
            throw new OAuthException("unsupported_grant_type", "grant_type must be authorization_code or refresh_token.");

        var client = await server.FindClient(Param(form, "client_id"), context.RequestAborted);
        if (client is null || !client.Accepts(Param(form, "client_secret")))
            throw new OAuthException("invalid_client", "Client authentication failed.", StatusCodes.Status401Unauthorized);
        if (!ValidScope(Param(form, "scope")))
            throw new OAuthException("invalid_scope", "The only supported scope is mcp.");
        if (!ValidResource(Param(form, "resource"), context.Request))
            throw new OAuthException("invalid_target", "resource must be this server's MCP endpoint.");

        var resource = PublicOrigin.McpResource(context.Request);
        var tokens = grantType == "authorization_code"
            ? await server.ExchangeCode(client, Required(form, "code"), Verifier(Required(form, "code_verifier")),
                Required(form, "redirect_uri"), resource, context.RequestAborted)
            : await server.Refresh(client, Required(form, "refresh_token"), resource, context.RequestAborted);
        return Results.Json(new
        {
            access_token = tokens.AccessToken,
            token_type = "Bearer",
            expires_in = (int)OAuthServer.AccessTokenLifetime.TotalSeconds,
            refresh_token = tokens.RefreshToken,
            scope = tokens.Scopes,
        });
    }

    /// <summary>
    /// Authenticates the client calling the revocation endpoint (RFC 7009 §2.1), or returns null when the request names
    /// no client. A named client must exist and present exactly the credentials it registered with: its secret for
    /// <c>client_secret_post</c>, none for public clients. A secret without a client_id cannot be checked.
    /// </summary>
    private static async Task<OAuthClient?> RevocationCaller(IFormCollection form, OAuthServer server,
        CancellationToken cancellationToken)
    {
        var clientId = Param(form, "client_id");
        var secret = Param(form, "client_secret");
        if (clientId is null && secret is null)
            return null;
        var client = clientId is null ? null : await server.FindClient(clientId, cancellationToken);
        return client is not null && client.Accepts(secret)
            ? client
            : throw new OAuthException("invalid_client", "Client authentication failed.", StatusCodes.Status401Unauthorized);
    }

    /// <summary>
    /// Validates an authorization request and returns the client for the consent page. OAuth parameters are checked
    /// before the session, so an invalid request is a 400 even for signed-out users.
    /// </summary>
    private static async Task<IResult> Context(HttpContext context, OAuthServer server, HouseholdStore households)
    {
        string? Query(string name) => Param(context.Request.Query[name], name);
        var request = await Validate(new AuthorizationRequest(Query("client_id"), Query("redirect_uri"),
            Query("response_type"), Query("code_challenge"), Query("code_challenge_method"), Query("scope"),
            Query("resource"), Query("state")), context, server);
        if (!context.User.Identity!.IsAuthenticated)
            return Results.Unauthorized();

        var userId = AppSessions.UserId(context.User);
        return Results.Ok(new
        {
            userId,
            request.Client.ClientId,
            request.Client.ClientName,
            request.RedirectUri,
            Scopes = request.Scopes.Split(' '),
            Households = await households.List(userId, context.RequestAborted),
            request.State,
        });
    }

    /// <summary>
    /// Records the user's consent. Denial needs no household; approval needs the user to be a member of the chosen
    /// household and returns a redirect carrying a new single-use authorization code.
    /// </summary>
    private static async Task<IResult> Decide(JsonElement body, HttpContext context, OAuthServer server,
        NpgsqlDataSource source, TimeProvider clock)
    {
        if (body.ValueKind != JsonValueKind.Object)
            throw new OAuthException("invalid_request", "Expected a decision object.");

        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var property in body.EnumerateObject())
            if (!names.Add(property.Name))
                throw new OAuthException("invalid_request", "Decision parameters must not be repeated.");

        Decision decision;
        try
        {
            decision = body.Deserialize<Decision>(JsonSerializerOptions.Web)!;
        }
        catch (JsonException)
        {
            throw new OAuthException("invalid_request", "Invalid decision parameters.");
        }

        if (!Guid.TryParse(decision.ExpectedUserId, out var expectedUserId))
            throw new OAuthException("invalid_request", "expectedUserId must be a GUID.");

        var request = await Validate(new AuthorizationRequest(decision.ClientId, decision.RedirectUri, "code",
            decision.CodeChallenge, decision.CodeChallengeMethod, decision.Scope, decision.Resource, decision.State),
            context, server);
        var userId = AppSessions.UserId(context.User);
        if (expectedUserId != userId)
            return Results.Conflict(new
            {
                error = "account_changed",
                errorDescription = "登入帳號已變更，請重新確認授權。",
                redirectTo = (string?)null,
            });

        if (!decision.Approved)
            return Results.Ok(new { redirectTo = Redirect(request.RedirectUri, ("error", "access_denied"), ("state", request.State)) });
        if (decision.HouseholdId is not { } householdId)
            throw new OAuthException("invalid_request", "householdId is required to approve.");

        var actor = new HouseholdActor(householdId, userId);
        return await HouseholdAccess.Run(source, actor, async (transaction, cancellationToken) =>
        {
            var grant = new OAuthGrant(Guid.NewGuid(), request.Client.ClientId, actor, request.Scopes, request.Resource);
            var code = await OAuthServer.CreateCode(transaction, grant, request.RedirectUri, request.CodeChallenge,
                clock.GetUtcNow(), cancellationToken);
            return Results.Ok(new { redirectTo = Redirect(request.RedirectUri, ("code", code), ("state", request.State)) });
        }, () => Results.Forbid(), context.RequestAborted);
    }

    /// <summary>
    /// Checks an authorization request. An unknown client or unregistered redirect URI never yields a redirect; any
    /// later error carries a redirect back to the client with the error and state.
    /// </summary>
    private static async Task<ValidAuthorization> Validate(AuthorizationRequest request, HttpContext context,
        OAuthServer server)
    {
        var client = await server.FindClient(request.ClientId, context.RequestAborted)
            ?? throw new OAuthException("invalid_client", "Unknown client_id.");
        if (request.RedirectUri is not { } redirectUri ||
            client.RedirectUris.FirstOrDefault(uri => RedirectMatches(uri, redirectUri)) is not { } registered)
            throw new OAuthException("invalid_redirect_uri", "redirect_uri is not registered for this client.");
        if (new[] { redirectUri, registered }.Any(HasReservedParameter))
            throw new OAuthException("invalid_redirect_uri", "redirect_uri must not contain code, error, or state.");

        OAuthException Fail(string error, string description) => new(error, description,
            redirectTo: Redirect(redirectUri, ("error", error), ("error_description", description), ("state", request.State)));
        if (request.ResponseType != "code")
            throw Fail("unsupported_response_type", "response_type must be code.");
        if (!CodeChallenge().IsMatch(request.CodeChallenge ?? ""))
            throw Fail("invalid_request", "code_challenge must be 43 to 128 base64url characters.");
        if (request.CodeChallengeMethod != "S256")
            throw Fail("invalid_request", "code_challenge_method must be S256.");
        if (!ValidScope(request.Scope))
            throw Fail("invalid_scope", "The only supported scope is mcp.");
        if (!ValidResource(request.Resource, context.Request))
            throw Fail("invalid_target", "resource must be this server's MCP endpoint.");

        return new ValidAuthorization(client, redirectUri, OAuthServer.McpScope, request.CodeChallenge!,
            request.Resource is null ? null : PublicOrigin.McpResource(context.Request), request.State);
    }

    /// <summary>
    /// Redirect URIs match exactly, except that a registered loopback http URI accepts any port (RFC 8252 §7.3),
    /// because native clients listen on an ephemeral port. A requested loopback port must be 1 to 65535, checked
    /// before the exact match too.
    /// </summary>
    private static bool RedirectMatches(string registered, string requested)
    {
        var actual = LoopbackRedirect().Match(requested);
        if (actual.Success && !ValidPort(actual.Groups["port"]) || HasLoopbackPortZero(requested))
            return false;
        if (registered == requested)
            return true;
        var expected = LoopbackRedirect().Match(registered);
        return expected.Success && actual.Success && expected.Groups["host"].Value == actual.Groups["host"].Value &&
            expected.Groups["rest"].Value == actual.Groups["rest"].Value;
    }

    /// <summary>An omitted port (the scheme default) or a decimal port from 1 to 65535.</summary>
    private static bool ValidPort(Group port) => !port.Success || int.Parse(port.Value) is >= 1 and <= 65535;

    /// <summary>
    /// Registration parses with Uri, which normalizes the scheme and host (HTTP://LOCALHOST, [0:0:0:0:0:0:0:1],
    /// 127.1), so a loopback URI the case-sensitive regex misses can be registered and then requested verbatim.
    /// Uri refuses ports above 65535, which leaves port 0 as the only out-of-range port such a URI can carry.
    /// </summary>
    private static bool HasLoopbackPortZero(string redirectUri) =>
        Uri.TryCreate(redirectUri, UriKind.Absolute, out var uri) && uri.Scheme == Uri.UriSchemeHttp &&
        LoopbackHosts.Contains(uri.Host) && uri.Port == 0;

    /// <summary>Printable ASCII without fragments; https anywhere or http on a loopback host; no userinfo.</summary>
    private static bool SafeRedirectUri(string? value) =>
        RedirectUriText().IsMatch(value ?? "") && Uri.TryCreate(value, UriKind.Absolute, out var uri) &&
        uri.UserInfo.Length == 0 &&
        (uri.Scheme == Uri.UriSchemeHttps || uri.Scheme == Uri.UriSchemeHttp && LoopbackHosts.Contains(uri.Host)) &&
        !HasReservedParameter(value!);

    private static bool HasReservedParameter(string redirectUri)
    {
        var start = redirectUri.IndexOf('?');
        if (start < 0)
            return false;

        // ParseQuery groups keys case-insensitively, which could hide "code" after "Code".
        foreach (var pair in new QueryStringEnumerable(redirectUri.AsMemory(start)))
            if (pair.DecodeName().Span is "code" or "error" or "state")
                return true;
        return false;
    }

    /// <summary>scope may be omitted (meaning mcp) or name only mcp.</summary>
    private static bool ValidScope(string? scope) => string.IsNullOrWhiteSpace(scope) ||
        scope.Split(' ', StringSplitOptions.RemoveEmptyEntries).All(name => name == OAuthServer.McpScope);

    /// <summary>resource may be omitted or name this server's MCP endpoint, with or without a trailing slash.</summary>
    private static bool ValidResource(string? resource, HttpRequest request) =>
        resource is null || resource.TrimEnd('/') == PublicOrigin.McpResource(request);

    private static string Redirect(string redirectUri, params (string Name, string? Value)[] parameters) =>
        QueryHelpers.AddQueryString(redirectUri, parameters.Select(parameter =>
            new KeyValuePair<string, string?>(parameter.Name, parameter.Value)));

    private static async Task<IFormCollection> Form(HttpContext context) => context.Request.HasFormContentType
        ? await context.Request.ReadFormAsync(context.RequestAborted)
        : throw new OAuthException("invalid_request", "The body must be application/x-www-form-urlencoded.");

    /// <summary>A form or query parameter; repeating a parameter is an error (RFC 6749 §3.1).</summary>
    private static string? Param(IFormCollection form, string name) => Param(form[name], name);

    private static string? Param(Microsoft.Extensions.Primitives.StringValues values, string name) => values.Count switch
    {
        0 => null,
        1 => values[0],
        _ => throw new OAuthException("invalid_request", $"{name} must not be repeated."),
    };

    private static string Required(IFormCollection form, string name) => Param(form, name) is { Length: > 0 } value
        ? value
        : throw new OAuthException("invalid_request", $"{name} is required.");

    private static string Verifier(string verifier) => CodeChallenge().IsMatch(verifier)
        ? verifier
        : throw new OAuthException("invalid_request", "code_verifier must be 43 to 128 unreserved characters.");

    private static OAuthException InvalidMetadata(string description) => new("invalid_client_metadata", description);

    // RFC 7636 code_challenge and code_verifier syntax.
    [GeneratedRegex("^[A-Za-z0-9._~-]{43,128}$")]
    private static partial Regex CodeChallenge();

    // Printable ASCII except '#', so redirect URIs carry no fragment, whitespace or control characters.
    [GeneratedRegex("^[\\x21\\x22\\x24-\\x7E]{1,2000}$")]
    private static partial Regex RedirectUriText();

    [GeneratedRegex("^http://(?<host>127\\.0\\.0\\.1|localhost|\\[::1\\])(?::(?<port>[0-9]{1,5}))?(?<rest>[/?].*)?$")]
    private static partial Regex LoopbackRedirect();

    private sealed record ClientMetadata(string?[]? RedirectUris, string? ClientName, string? TokenEndpointAuthMethod,
        string[]? GrantTypes, string[]? ResponseTypes);

    private sealed record AuthorizationRequest(string? ClientId, string? RedirectUri, string? ResponseType,
        string? CodeChallenge, string? CodeChallengeMethod, string? Scope, string? Resource, string? State);

    private sealed record ValidAuthorization(OAuthClient Client, string RedirectUri, string Scopes, string CodeChallenge,
        string? Resource, string? State);

    private sealed record Decision(string? ExpectedUserId, bool Approved, Guid? HouseholdId, string? ClientId, string? RedirectUri, string? State,
        string? CodeChallenge, string? CodeChallengeMethod, string? Scope, string? Resource);
}
