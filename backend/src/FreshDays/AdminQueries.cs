using Npgsql;

namespace FreshDays;

internal sealed record AdminPage(int Page, int PageSize)
{
    public long Offset => (long)(Page - 1) * PageSize;
}

/// <summary>
/// Read-only aggregates for the system admin dashboard. Privacy line: nothing here selects inventory or shopping item
/// names, extra fields or notes, token plaintext or hashes, or LINE user IDs; item tables are only counted.
/// Days are Asia/Taipei calendar days (UTC+8), the same as expiry reminders.
/// </summary>
internal sealed class AdminQueries(NpgsqlDataSource source, TimeProvider clock)
{
    /// <summary>A timestamptz column as a Taipei calendar date.</summary>
    private static string LocalDay(string column) => $"((({column}) AT TIME ZONE 'UTC') + INTERVAL '8 hours')::date";

    /// <summary>Per-household inventory counts. Expiry uses the same rules as the household app and LINE reminders.</summary>
    private const string InventoryStats = """
        SELECT household_id,
            count(*) FILTER (WHERE active) AS active,
            count(*) FILTER (WHERE active AND expiry BETWEEN @today AND @soon) AS expiring,
            count(*) FILTER (WHERE active AND expiry < @today) AS expired,
            count(*) FILTER (WHERE NOT active) AS consumed
        FROM (
            SELECT household_id, extra->>'status' IS DISTINCT FROM 'consumed' AS active,
                CASE WHEN jsonb_typeof(expires_at) = 'string' AND expires_at #>> '{}' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
                          AND pg_input_is_valid(expires_at #>> '{}', 'date')
                     THEN (expires_at #>> '{}')::date END AS expiry
            FROM inventory_items
        ) AS items
        GROUP BY household_id
        """;

    /// <summary>Per-household shopping counts; like the household app, only truthy JSON values count as bought.</summary>
    private const string ShoppingStats = """
        SELECT household_id, count(*) FILTER (WHERE NOT bought) AS pending, count(*) FILTER (WHERE bought) AS bought
        FROM (
            SELECT household_id,
                COALESCE(completed NOT IN ('null'::jsonb, 'false'::jsonb, '0'::jsonb, '""'::jsonb), false) AS bought
            FROM shopping_items
        ) AS items
        GROUP BY household_id
        """;

    /// <summary>OAuth grants that can still be refreshed, the same set members see in their grant list.</summary>
    private const string ActiveGrants = """
        SELECT refresh.grant_id, refresh.household_id, refresh.user_id, client.client_name,
            COALESCE(min(code.created_at), (
                SELECT min(history.created_at) FROM oauth_refresh_tokens AS history
                WHERE history.grant_id = refresh.grant_id)) AS created_at,
            GREATEST(
                (SELECT max(used.last_used_at) FROM oauth_access_tokens AS used WHERE used.grant_id = refresh.grant_id),
                (SELECT max(used.last_used_at) FROM oauth_refresh_tokens AS used WHERE used.grant_id = refresh.grant_id))
                AS last_used_at
        FROM oauth_refresh_tokens AS refresh
        JOIN oauth_clients AS client ON client.client_id = refresh.client_id
        LEFT JOIN oauth_authorization_codes AS code ON code.grant_id = refresh.grant_id
        WHERE refresh.revoked_at IS NULL AND refresh.rotated_at IS NULL AND refresh.expires_at > @now
        GROUP BY refresh.grant_id, refresh.household_id, refresh.user_id, client.client_name
        """;

    private const string PendingInvitation = "redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > @now";

    /// <summary>Inventory and shopping rows created or updated since @since, one row per event.</summary>
    private const string Activity = """
        SELECT household_id, created_at AS at FROM inventory_items WHERE created_at >= @since
        UNION ALL SELECT household_id, updated_at FROM inventory_items WHERE updated_at >= @since
        UNION ALL SELECT household_id, created_at FROM shopping_items WHERE created_at >= @since
        UNION ALL SELECT household_id, updated_at FROM shopping_items WHERE updated_at >= @since
        """;

    private const string AuditColumns = "id, actor_user_id, actor_email, action, target_type, target_id, summary, created_at";

    public async Task<object> Overview(int days)
    {
        var clock = Clock();
        var since = clock.StartOf(clock.Today.AddDays(-29));
        var kpis = await Rows($$"""
            WITH activity AS ({{Activity}}), inventory AS ({{InventoryStats}}), shopping AS ({{ShoppingStats}}),
            grants AS ({{ActiveGrants}})
            SELECT
                (SELECT count(*) FROM users),
                (SELECT count(*) FROM users WHERE created_at >= @week),
                (SELECT count(*) FROM users WHERE created_at >= @since),
                (SELECT count(*) FROM households),
                (SELECT count(*) FROM households WHERE created_at >= @week),
                (SELECT count(*) FROM households WHERE created_at >= @since),
                (SELECT count(DISTINCT household_id) FROM activity WHERE at >= @week),
                (SELECT count(DISTINCT household_id) FROM activity),
                (SELECT COALESCE(sum(active), 0) FROM inventory),
                (SELECT COALESCE(sum(expiring), 0) FROM inventory),
                (SELECT COALESCE(sum(expired), 0) FROM inventory),
                (SELECT COALESCE(sum(pending), 0) FROM shopping),
                (SELECT count(DISTINCT household_id) FROM line_bindings),
                (SELECT count(*) FROM (
                    SELECT household_id FROM mcp_api_tokens WHERE revoked_at IS NULL
                    UNION SELECT household_id FROM grants) AS enabled),
                (SELECT count(*) FROM (
                    SELECT household_id FROM mcp_api_tokens WHERE last_used_at >= @week
                    UNION SELECT household_id FROM oauth_access_tokens WHERE last_used_at >= @week
                    UNION SELECT household_id FROM oauth_refresh_tokens WHERE last_used_at >= @week) AS used);
            """, reader => new
        {
            totalUsers = reader.GetInt64(0),
            newUsers7d = reader.GetInt64(1),
            newUsers30d = reader.GetInt64(2),
            totalHouseholds = reader.GetInt64(3),
            newHouseholds7d = reader.GetInt64(4),
            newHouseholds30d = reader.GetInt64(5),
            activeHouseholds7d = reader.GetInt64(6),
            activeHouseholds30d = reader.GetInt64(7),
            activeInventoryCount = reader.GetInt64(8),
            expiringSoonInventoryCount = reader.GetInt64(9),
            expiredInventoryCount = reader.GetInt64(10),
            pendingShoppingCount = reader.GetInt64(11),
            lineBoundHouseholdsCount = reader.GetInt64(12),
            mcpEnabledHouseholdsCount = reader.GetInt64(13),
            mcpActiveHouseholds7d = reader.GetInt64(14),
        }, clock.Parameters(("since", since), ("week", clock.StartOf(clock.Today.AddDays(-6)))));

        var first = clock.Today.AddDays(1 - days);
        var series = await Rows($$"""
            WITH activity AS ({{Activity}}), days AS (
                SELECT @first::date + step AS day FROM generate_series(0, @days - 1) AS step
            )
            SELECT day,
                (SELECT count(*) FROM users WHERE {{LocalDay("users.created_at")}} = day AND created_at >= @since),
                (SELECT count(*) FROM households WHERE {{LocalDay("households.created_at")}} = day AND created_at >= @since),
                (SELECT count(DISTINCT household_id) FROM activity WHERE {{LocalDay("at")}} = day)
            FROM days
            ORDER BY day;
            """, reader => new
        {
            date = reader.GetFieldValue<DateOnly>(0).ToString("yyyy-MM-dd"),
            newUsers = reader.GetInt64(1),
            newHouseholds = reader.GetInt64(2),
            activeHouseholds = reader.GetInt64(3),
        }, [new("since", clock.StartOf(first)), new("first", first), new("days", days)]);

        var recentAuditLogs = await Rows($"SELECT {AuditColumns} FROM admin_audit_logs ORDER BY created_at DESC, id DESC LIMIT 10;",
            AuditLog, []);
        return new { days, kpis = kpis[0], series, recentAuditLogs };
    }

    public async Task<object> Users(string? query, AdminPage page)
    {
        var clock = Clock();
        const string filter = """
            (@query::text IS NULL OR strpos(lower(users.email), lower(@query)) > 0
                OR strpos(lower(COALESCE(users.display_name, '')), lower(@query)) > 0)
            """;
        var total = await Count($"SELECT count(*) FROM users WHERE {filter};", Search(query));
        var items = await Rows($$"""
            WITH grants AS ({{ActiveGrants}})
            SELECT users.id, users.email, users.display_name, users.avatar_id, users.created_at,
                GREATEST(users.last_active_at,
                    (SELECT max(token.last_used_at) FROM mcp_api_tokens AS token
                     WHERE token.user_id = users.id AND token.revoked_at IS NULL),
                    (SELECT max(grants.last_used_at) FROM grants WHERE grants.user_id = users.id)),
                (SELECT count(*) FROM household_members AS member WHERE member.user_id = users.id),
                (SELECT count(*) FROM app_sessions AS session WHERE session.user_id = users.id AND session.expires_at > @now),
                (SELECT count(*) FROM mcp_api_tokens AS token WHERE token.user_id = users.id AND token.revoked_at IS NULL),
                (SELECT count(*) FROM grants WHERE grants.user_id = users.id)
            FROM users
            WHERE {{filter}}
            ORDER BY users.created_at DESC NULLS LAST, users.email, users.id
            LIMIT @limit OFFSET @offset;
            """, reader => new
        {
            id = reader.GetGuid(0),
            email = reader.GetString(1),
            displayName = DisplayName(reader, 2, 1),
            avatarId = reader.GetString(3),
            createdAt = reader.GetFieldValue<DateTimeOffset?>(4),
            lastActiveAt = reader.GetFieldValue<DateTimeOffset?>(5),
            householdCount = reader.GetInt64(6),
            activeSessionCount = reader.GetInt64(7),
            activeMcpTokenCount = reader.GetInt64(8),
            activeOAuthGrantCount = reader.GetInt64(9),
        }, [.. clock.Parameters(), .. Search(query), .. Paging(page)]);
        return new { items, total, page = page.Page, pageSize = page.PageSize };
    }

    public async Task<object?> User(Guid userId)
    {
        var clock = Clock();
        var user = (await Rows($$"""
            WITH grants AS ({{ActiveGrants}})
            SELECT users.id, users.email, users.display_name, users.avatar_id, users.created_at,
                GREATEST(users.last_active_at,
                    (SELECT max(token.last_used_at) FROM mcp_api_tokens AS token
                     WHERE token.user_id = users.id AND token.revoked_at IS NULL),
                    (SELECT max(grants.last_used_at) FROM grants WHERE grants.user_id = users.id)),
                (SELECT count(*) FROM app_sessions AS session WHERE session.user_id = users.id AND session.expires_at > @now),
                (SELECT min(expires_at) FROM app_sessions AS session WHERE session.user_id = users.id AND session.expires_at > @now),
                (SELECT max(expires_at) FROM app_sessions AS session WHERE session.user_id = users.id AND session.expires_at > @now)
            FROM users WHERE users.id = @user;
            """, reader => new
        {
            id = reader.GetGuid(0),
            email = reader.GetString(1),
            displayName = DisplayName(reader, 2, 1),
            avatarId = reader.GetString(3),
            createdAt = reader.GetFieldValue<DateTimeOffset?>(4),
            lastActiveAt = reader.GetFieldValue<DateTimeOffset?>(5),
            sessions = new
            {
                activeCount = reader.GetInt64(6),
                nextExpiresAt = reader.GetFieldValue<DateTimeOffset?>(7),
                latestExpiresAt = reader.GetFieldValue<DateTimeOffset?>(8),
            },
        }, [.. clock.Parameters(), new("user", userId)])).SingleOrDefault();
        if (user is null)
            return null;

        var households = await Rows("""
            SELECT households.id, households.name, member.role, member.role_label, member.joined_at
            FROM household_members AS member JOIN households ON households.id = member.household_id
            WHERE member.user_id = @user
            ORDER BY households.name, households.id;
            """, reader => new
        {
            householdId = reader.GetGuid(0),
            householdName = reader.GetString(1),
            role = reader.GetString(2),
            roleLabel = reader[3] as string,
            joinedAt = reader.GetFieldValue<DateTimeOffset?>(4),
        }, [new("user", userId)]);
        var mcpTokens = await Rows("""
            SELECT token.id, token.name, token.token_prefix, token.household_id, households.name, token.created_at,
                token.last_used_at
            FROM mcp_api_tokens AS token JOIN households ON households.id = token.household_id
            WHERE token.user_id = @user AND token.revoked_at IS NULL
            ORDER BY token.created_at DESC, token.id;
            """, reader => new
        {
            id = reader.GetGuid(0),
            name = reader.GetString(1),
            tokenPrefix = reader.GetString(2),
            householdId = reader.GetGuid(3),
            householdName = reader.GetString(4),
            createdAt = reader.GetFieldValue<DateTimeOffset>(5),
            lastUsedAt = reader.GetFieldValue<DateTimeOffset?>(6),
        }, [new("user", userId)]);
        var oauthGrants = await Rows($$"""
            SELECT grants.grant_id, grants.client_name, grants.household_id, households.name, grants.created_at,
                grants.last_used_at
            FROM ({{ActiveGrants}}) AS grants JOIN households ON households.id = grants.household_id
            WHERE grants.user_id = @user
            ORDER BY grants.created_at DESC, grants.grant_id;
            """, reader => new
        {
            grantId = reader.GetGuid(0),
            clientName = reader.GetString(1),
            householdId = reader.GetGuid(2),
            householdName = reader.GetString(3),
            createdAt = reader.GetFieldValue<DateTimeOffset>(4),
            lastUsedAt = reader.GetFieldValue<DateTimeOffset?>(5),
        }, [.. clock.Parameters(), new("user", userId)]);
        return new
        {
            user.id, user.email, user.displayName, user.avatarId, user.createdAt, user.lastActiveAt, user.sessions,
            households, mcpTokens, oauthGrants,
        };
    }

    public async Task<object> Households(string? query, AdminPage page)
    {
        var clock = Clock();
        const string filter = "(@query::text IS NULL OR strpos(lower(households.name), lower(@query)) > 0)";
        var total = await Count($"SELECT count(*) FROM households WHERE {filter};", Search(query));
        var items = await Rows($$"""
            WITH inventory AS ({{InventoryStats}}), shopping AS ({{ShoppingStats}})
            SELECT households.id, households.name, households.created_at, households.last_active_at,
                (SELECT count(*) FROM household_members AS member WHERE member.household_id = households.id),
                COALESCE(inventory.active, 0), COALESCE(inventory.expiring, 0), COALESCE(inventory.expired, 0),
                COALESCE(shopping.pending, 0),
                EXISTS (SELECT 1 FROM line_bindings AS binding WHERE binding.household_id = households.id),
                (SELECT count(*) FROM household_invitations AS invitation
                 WHERE invitation.household_id = households.id AND {{PendingInvitation}})
            FROM households
            LEFT JOIN inventory ON inventory.household_id = households.id
            LEFT JOIN shopping ON shopping.household_id = households.id
            WHERE {{filter}}
            ORDER BY households.created_at DESC NULLS LAST, households.name, households.id
            LIMIT @limit OFFSET @offset;
            """, reader => new
        {
            id = reader.GetGuid(0),
            name = reader.GetString(1),
            createdAt = reader.GetFieldValue<DateTimeOffset?>(2),
            lastActiveAt = reader.GetFieldValue<DateTimeOffset?>(3),
            memberCount = reader.GetInt64(4),
            activeInventoryCount = reader.GetInt64(5),
            expiringSoonCount = reader.GetInt64(6),
            expiredCount = reader.GetInt64(7),
            pendingShoppingCount = reader.GetInt64(8),
            lineBound = reader.GetBoolean(9),
            pendingInvitationCount = reader.GetInt64(10),
        }, [.. clock.Parameters(), .. Search(query), .. Paging(page)]);
        return new { items, total, page = page.Page, pageSize = page.PageSize };
    }

    public async Task<object?> Household(Guid householdId)
    {
        var clock = Clock();
        NpgsqlParameter[] Parameters() => clock.Parameters(("household", householdId));
        var household = (await Rows($$"""
            WITH inventory AS ({{InventoryStats}}), shopping AS ({{ShoppingStats}})
            SELECT households.id, households.name, households.created_at, households.last_active_at,
                COALESCE(inventory.active, 0), COALESCE(inventory.expiring, 0), COALESCE(inventory.expired, 0),
                COALESCE(inventory.consumed, 0), COALESCE(shopping.pending, 0), COALESCE(shopping.bought, 0),
                (SELECT count(*) FROM line_bindings AS binding WHERE binding.household_id = households.id),
                (SELECT max(bound_at) FROM line_bindings AS binding WHERE binding.household_id = households.id)
            FROM households
            LEFT JOIN inventory ON inventory.household_id = households.id
            LEFT JOIN shopping ON shopping.household_id = households.id
            WHERE households.id = @household;
            """, reader => new
        {
            id = reader.GetGuid(0),
            name = reader.GetString(1),
            createdAt = reader.GetFieldValue<DateTimeOffset?>(2),
            lastActiveAt = reader.GetFieldValue<DateTimeOffset?>(3),
            inventory = new
            {
                activeCount = reader.GetInt64(4),
                expiringSoonCount = reader.GetInt64(5),
                expiredCount = reader.GetInt64(6),
                consumedCount = reader.GetInt64(7),
            },
            shopping = new { pendingCount = reader.GetInt64(8), completedCount = reader.GetInt64(9) },
            line = new
            {
                isBound = reader.GetInt64(10) > 0,
                boundAt = reader.GetFieldValue<DateTimeOffset?>(11),
                bindingCount = reader.GetInt64(10),
            },
        }, Parameters())).SingleOrDefault();
        if (household is null)
            return null;

        var members = await Rows("""
            SELECT member.user_id, users.display_name, users.email, users.avatar_id, member.role, member.role_label,
                member.joined_at
            FROM household_members AS member JOIN users ON users.id = member.user_id
            WHERE member.household_id = @household
            ORDER BY member.role DESC, users.email, member.user_id;
            """, reader => new
        {
            userId = reader.GetGuid(0),
            displayName = DisplayName(reader, 1, 2),
            email = reader.GetString(2),
            avatarId = reader.GetString(3),
            role = reader.GetString(4),
            roleLabel = reader[5] as string,
            joinedAt = reader.GetFieldValue<DateTimeOffset?>(6),
        }, Parameters());
        var pendingInvitations = await Rows($"""
            SELECT id, email, created_at, expires_at FROM household_invitations
            WHERE household_id = @household AND {PendingInvitation}
            ORDER BY expires_at, id;
            """, reader => new
        {
            id = reader.GetGuid(0),
            invitedEmail = reader.GetString(1),
            createdAt = reader.GetFieldValue<DateTimeOffset?>(2),
            expiresAt = reader.GetFieldValue<DateTimeOffset>(3),
        }, Parameters());
        var mcpTokens = await Rows("""
            SELECT token.id, token.name, token.token_prefix, token.user_id, users.email, token.created_at, token.last_used_at
            FROM mcp_api_tokens AS token JOIN users ON users.id = token.user_id
            WHERE token.household_id = @household AND token.revoked_at IS NULL
            ORDER BY token.created_at DESC, token.id;
            """, reader => new
        {
            id = reader.GetGuid(0),
            name = reader.GetString(1),
            tokenPrefix = reader.GetString(2),
            userId = reader.GetGuid(3),
            userEmail = reader.GetString(4),
            createdAt = reader.GetFieldValue<DateTimeOffset>(5),
            lastUsedAt = reader.GetFieldValue<DateTimeOffset?>(6),
        }, Parameters());
        var oauthGrants = await Rows($$"""
            SELECT grants.grant_id, grants.client_name, grants.user_id, users.email, grants.created_at, grants.last_used_at
            FROM ({{ActiveGrants}}) AS grants JOIN users ON users.id = grants.user_id
            WHERE grants.household_id = @household
            ORDER BY grants.created_at DESC, grants.grant_id;
            """, reader => new
        {
            grantId = reader.GetGuid(0),
            clientName = reader.GetString(1),
            userId = reader.GetGuid(2),
            userEmail = reader.GetString(3),
            createdAt = reader.GetFieldValue<DateTimeOffset>(4),
            lastUsedAt = reader.GetFieldValue<DateTimeOffset?>(5),
        }, Parameters());
        return new
        {
            household.id, household.name, household.createdAt, household.lastActiveAt, household.inventory,
            household.shopping, household.line, members, pendingInvitations, mcpTokens, oauthGrants,
        };
    }

    public async Task<object> AuditLogs(AdminPage page)
    {
        var total = await Count("SELECT count(*) FROM admin_audit_logs;", []);
        var items = await Rows($"""
            SELECT {AuditColumns} FROM admin_audit_logs ORDER BY created_at DESC, id DESC LIMIT @limit OFFSET @offset;
            """, AuditLog, Paging(page));
        return new { items, total, page = page.Page, pageSize = page.PageSize };
    }

    private static object AuditLog(NpgsqlDataReader reader) => new
    {
        id = reader.GetGuid(0),
        actorUserId = reader.GetFieldValue<Guid?>(1),
        actorEmail = reader.GetString(2),
        action = reader.GetString(3),
        targetType = reader.GetString(4),
        targetId = reader.GetString(5),
        summary = reader.GetString(6),
        createdAt = reader.GetFieldValue<DateTimeOffset>(7),
    };

    /// <summary>The stored display name, or the same fallback the household app shows for accounts that predate names.</summary>
    private static string DisplayName(NpgsqlDataReader reader, int name, int email) =>
        reader[name] as string ?? SessionUser.InitialName(reader.GetString(email), null);

    private static NpgsqlParameter[] Search(string? query) => [new("query", NpgsqlTypes.NpgsqlDbType.Text) { Value = (object?)query ?? DBNull.Value }];

    private static NpgsqlParameter[] Paging(AdminPage page) => [new("limit", page.PageSize), new("offset", page.Offset)];

    private AdminClock Clock() => new(clock.GetUtcNow());

    private async Task<long> Count(string sql, NpgsqlParameter[] parameters) =>
        (await Rows(sql, reader => reader.GetInt64(0), parameters))[0];

    private async Task<List<T>> Rows<T>(string sql, Func<NpgsqlDataReader, T> map, NpgsqlParameter[] parameters)
    {
        await using var command = source.CreateCommand(sql);
        command.Parameters.AddRange(parameters);
        var rows = new List<T>();
        await using var reader = await command.ExecuteReaderAsync();
        while (await reader.ReadAsync())
            rows.Add(map(reader));
        return rows;
    }

    /// <summary>The request time and the Taipei calendar day it falls on.</summary>
    private sealed record AdminClock(DateTimeOffset Now)
    {
        public DateOnly Today { get; } = DateOnly.FromDateTime(LineService.Taipei(Now).DateTime);

        /// <summary>Midnight at the start of a Taipei day, in UTC.</summary>
        public DateTimeOffset StartOf(DateOnly day) =>
            new DateTimeOffset(day.ToDateTime(TimeOnly.MinValue), TimeSpan.FromHours(8)).ToUniversalTime();

        public NpgsqlParameter[] Parameters(params (string Name, object Value)[] extra) =>
        [
            new("now", Now.ToUniversalTime()), new("today", Today), new("soon", Today.AddDays(3)),
            .. extra.Select(parameter => new NpgsqlParameter(parameter.Name, parameter.Value)),
        ];
    }
}
