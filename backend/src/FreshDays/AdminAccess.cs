using Npgsql;

namespace FreshDays;

/// <summary>
/// System administrators, listed by email in <c>ADMIN_EMAILS</c> (comma separated, trimmed, case-insensitive). An
/// unset or empty list admits nobody.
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
            SELECT EXISTS (SELECT 1 FROM users WHERE id = @user AND lower(email) = ANY(@emails));
            """);
        command.Parameters.AddWithValue("user", userId);
        command.Parameters.AddWithValue("emails", emails.ToArray());
        return (bool)(await command.ExecuteScalarAsync(cancellationToken))!;
    }
}
