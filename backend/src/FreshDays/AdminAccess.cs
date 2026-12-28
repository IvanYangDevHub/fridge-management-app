using Npgsql;

namespace FreshDays;

/// <summary>
/// System administrators, listed by email in <c>ADMIN_EMAILS</c> (comma separated, trimmed, case-insensitive). An
/// unset or empty list admits nobody. Like the legacy household claim, only an email Google is authoritative for
/// (Gmail or a Google Workspace domain) counts, so a lapsed custom domain cannot be re-registered into admin access.
/// </summary>
internal sealed class AdminAccess(NpgsqlDataSource source, IConfiguration configuration)
{
    private readonly HashSet<string> emails = Parse(configuration["ADMIN_EMAILS"]);

    public static HashSet<string> Parse(string? setting) =>
        (setting ?? "").Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries)
            .Select(email => email.ToLowerInvariant()).ToHashSet(StringComparer.Ordinal);

    /// <summary>Checks the user's current email against the list.</summary>
    public async Task<bool> IsAdmin(Guid userId, CancellationToken cancellationToken)
    {
        if (emails.Count == 0)
            return false;

        await using var command = source.CreateCommand("""
            SELECT lower(email) FROM users WHERE id = @user AND google_email_authoritative;
            """);
        command.Parameters.AddWithValue("user", userId);
        return await command.ExecuteScalarAsync(cancellationToken) is string email && emails.Contains(email);
    }
}
