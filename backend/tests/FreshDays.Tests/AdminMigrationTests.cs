using Npgsql;
using Xunit;

namespace FreshDays.Tests;

public class AdminMigrationTests
{
    private const string NewColumns = """
        SELECT string_agg(table_name || '.' || column_name || ':' || data_type || ':' || is_nullable, ','
                          ORDER BY table_name, column_name)
        FROM information_schema.columns
        WHERE table_schema = current_schema() AND (table_name, column_name) IN (
            ('users', 'created_at'), ('users', 'last_active_at'), ('households', 'created_at'),
            ('households', 'last_active_at'), ('household_members', 'joined_at'), ('inventory_items', 'created_at'),
            ('inventory_items', 'updated_at'), ('shopping_items', 'created_at'), ('shopping_items', 'updated_at'),
            ('line_bindings', 'bound_at'), ('household_invitations', 'created_at'))
        """;

    private const string ExpectedColumns =
        "household_invitations.created_at:timestamp with time zone:YES," +
        "household_members.joined_at:timestamp with time zone:YES," +
        "households.created_at:timestamp with time zone:YES,households.last_active_at:timestamp with time zone:YES," +
        "inventory_items.created_at:timestamp with time zone:YES,inventory_items.updated_at:timestamp with time zone:YES," +
        "line_bindings.bound_at:timestamp with time zone:YES," +
        "shopping_items.created_at:timestamp with time zone:YES,shopping_items.updated_at:timestamp with time zone:YES," +
        "users.created_at:timestamp with time zone:YES,users.last_active_at:timestamp with time zone:YES";

    [Fact]
    public async Task AFreshDatabaseGetsTheAuditTableItsIndexAndNullableTimes()
    {
        await using var database = new PostgresTestDatabase();
        await database.Initialize();
        await using var source = NpgsqlDataSource.Create(database.IsolatedConnectionString);
        await PostgresMigrations.Apply(source);
        await PostgresMigrations.Apply(source);

        Assert.Equal(10, await Scalar<int>(source, "SELECT max(version) FROM schema_migrations"));
        Assert.Equal("action:NO,actor_email:NO,actor_user_id:YES,created_at:NO,id:NO,summary:NO,target_id:NO,target_type:NO",
            await Scalar<string>(source, """
                SELECT string_agg(column_name || ':' || is_nullable, ',' ORDER BY column_name)
                FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'admin_audit_logs'
                """));
        Assert.Equal("CREATE INDEX admin_audit_logs_recent ON admin_audit_logs USING btree (created_at DESC, id DESC)",
            (await Scalar<string>(source, "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'admin_audit_logs_recent'"))!
                .Replace(await Scalar<string>(source, "SELECT current_schema() || '.'") ?? "", ""));
        Assert.Equal(ExpectedColumns, await Scalar<string>(source, NewColumns));

        await using var invalid = source.CreateCommand("""
            INSERT INTO admin_audit_logs (id, actor_email, action, target_type, target_id, summary, created_at)
            VALUES (gen_random_uuid(), 'a@gmail.com', 'delete_household', 'user', 'x', 's', now());
            """);
        Assert.Equal(PostgresErrorCodes.CheckViolation,
            (await Assert.ThrowsAsync<PostgresException>(() => invalid.ExecuteNonQueryAsync())).SqlState);
    }

    [Fact]
    public async Task UpgradingFromVersionNineKeepsDataAndLeavesHistoricTimesNull()
    {
        await using var database = new PostgresTestDatabase();
        await database.Initialize();
        await using var source = NpgsqlDataSource.Create(database.IsolatedConnectionString);
        await PostgresMigrations.Apply(source);
        await Execute(source, AdminTestKit.DowngradeToVersion9);
        Assert.Equal(9, await Scalar<int>(source, "SELECT max(version) FROM schema_migrations"));
        Assert.Null(await Scalar<string>(source, "SELECT to_regclass('admin_audit_logs')::text"));

        await Execute(source, """
            INSERT INTO users (id, google_sub, email) VALUES ('11111111-1111-1111-1111-111111111111', 'sub', 'a@gmail.com');
            INSERT INTO households (id, name) VALUES ('22222222-2222-2222-2222-222222222222', 'Home');
            INSERT INTO household_members (household_id, user_id, role)
            VALUES ('22222222-2222-2222-2222-222222222222', '11111111-1111-1111-1111-111111111111', 'owner');
            INSERT INTO inventory_items (household_id, id, name, position) VALUES ('22222222-2222-2222-2222-222222222222', 'i', 'Milk', 1);
            INSERT INTO shopping_items (household_id, id, name, position) VALUES ('22222222-2222-2222-2222-222222222222', 's', 'Rice', 1);
            INSERT INTO line_bindings (line_user_id, household_id, user_id)
            VALUES ('U1', '22222222-2222-2222-2222-222222222222', '11111111-1111-1111-1111-111111111111');
            INSERT INTO household_invitations (id, household_id, email, token_hash, expires_at)
            VALUES ('33333333-3333-3333-3333-333333333333', '22222222-2222-2222-2222-222222222222', 'b@gmail.com', '\x01', now());
            """);
        await PostgresMigrations.Apply(source);
        await PostgresMigrations.Apply(source);

        Assert.Equal("1,2,3,4,5,6,7,8,9,10", await Scalar<string>(source,
            "SELECT string_agg(version::text, ',' ORDER BY version) FROM schema_migrations"));
        Assert.Equal(ExpectedColumns, await Scalar<string>(source, NewColumns));
        Assert.Equal(0L, await Scalar<long>(source, "SELECT count(*) FROM admin_audit_logs"));
        Assert.Equal("1,2,1,1,1,1,1", await Scalar<string>(source, """
            SELECT concat_ws(',',
                (SELECT count(*) FROM users WHERE email = 'a@gmail.com' AND created_at IS NULL AND last_active_at IS NULL),
                (SELECT count(*) FROM households WHERE created_at IS NULL AND last_active_at IS NULL),
                (SELECT count(*) FROM household_members WHERE joined_at IS NULL),
                (SELECT count(*) FROM inventory_items WHERE name = 'Milk' AND created_at IS NULL AND updated_at IS NULL),
                (SELECT count(*) FROM shopping_items WHERE name = 'Rice' AND created_at IS NULL AND updated_at IS NULL),
                (SELECT count(*) FROM line_bindings WHERE bound_at IS NULL),
                (SELECT count(*) FROM household_invitations WHERE created_at IS NULL))
            """));
    }

    [Fact]
    public async Task DeletingTheActorKeepsTheAuditRecordWithoutItsUserReference()
    {
        await using var database = new PostgresTestDatabase();
        await database.Initialize();
        await using var source = NpgsqlDataSource.Create(database.IsolatedConnectionString);
        await PostgresMigrations.Apply(source);
        await Execute(source, """
            INSERT INTO users (id, google_sub, email) VALUES ('11111111-1111-1111-1111-111111111111', 'sub', 'a@gmail.com');
            INSERT INTO admin_audit_logs (id, actor_user_id, actor_email, action, target_type, target_id, summary, created_at)
            VALUES (gen_random_uuid(), '11111111-1111-1111-1111-111111111111', 'a@gmail.com', 'revoke_user_sessions',
                    'user', 'x', 's', now());
            DELETE FROM users;
            """);
        Assert.Equal("a@gmail.com", await Scalar<string>(source,
            "SELECT actor_email FROM admin_audit_logs WHERE actor_user_id IS NULL"));
    }

    private static async Task Execute(NpgsqlDataSource source, string sql)
    {
        await using var command = source.CreateCommand(sql);
        await command.ExecuteNonQueryAsync();
    }

    private static async Task<T?> Scalar<T>(NpgsqlDataSource source, string sql)
    {
        await using var command = source.CreateCommand(sql);
        var result = await command.ExecuteScalarAsync();
        return result is DBNull or null ? default : (T)result;
    }
}
