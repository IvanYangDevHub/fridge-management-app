using Npgsql;

namespace FreshDays;

public static class PostgresMigrations
{
    public static async Task Apply(NpgsqlDataSource source)
    {
        await using var connection = await source.OpenConnectionAsync();
        await using var transaction = await connection.BeginTransactionAsync();
        await Apply(transaction);
        await transaction.CommitAsync();
    }

    public static async Task Apply(NpgsqlTransaction transaction)
    {
        var connection = transaction.Connection!;
        await using var setup = new NpgsqlCommand("""
            SELECT pg_advisory_xact_lock(12685, 6);
            CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY);
            """, connection, transaction);
        await setup.ExecuteNonQueryAsync();
        await ApplyVersion(connection, transaction, 1, InitialSchema);
        await ApplyVersion(connection, transaction, 2, IdentitySchema);
        await ApplyVersion(connection, transaction, 3, InvitationSchema);
        await ApplyVersion(connection, transaction, 4, LineHouseholdSchema);
        await ApplyVersion(connection, transaction, 5, AttributionIndexes);
        await ApplyVersion(connection, transaction, 6, LineDeliveryAndInvitationPrivacy);
        await ApplyVersion(connection, transaction, 7, McpApiTokens);
        await ApplyVersion(connection, transaction, 8, OAuthSchema);
        await ApplyVersion(connection, transaction, 9, Profiles);
        await ApplyVersion(connection, transaction, 10, AdminAuditAndActivity);
    }

    // System administration: an audit trail of support actions, plus creation and activity times for the admin
    // dashboard. Existing rows keep NULL times; only writes after this migration record them.
    private const string AdminAuditAndActivity = """
        CREATE TABLE admin_audit_logs (
            id UUID PRIMARY KEY,
            actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
            actor_email TEXT NOT NULL,
            action TEXT NOT NULL CHECK (action IN
                ('revoke_user_sessions', 'revoke_mcp_token', 'revoke_oauth_grant', 'revoke_invitation')),
            target_type TEXT NOT NULL CHECK (target_type IN ('user', 'mcp_token', 'oauth_grant', 'invitation')),
            target_id TEXT NOT NULL,
            summary TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL
        );
        CREATE INDEX admin_audit_logs_recent ON admin_audit_logs (created_at DESC, id DESC);

        ALTER TABLE users ADD COLUMN created_at TIMESTAMPTZ, ADD COLUMN last_active_at TIMESTAMPTZ;
        ALTER TABLE households ADD COLUMN created_at TIMESTAMPTZ, ADD COLUMN last_active_at TIMESTAMPTZ;
        ALTER TABLE household_members ADD COLUMN joined_at TIMESTAMPTZ;
        ALTER TABLE inventory_items ADD COLUMN created_at TIMESTAMPTZ, ADD COLUMN updated_at TIMESTAMPTZ;
        ALTER TABLE shopping_items ADD COLUMN created_at TIMESTAMPTZ, ADD COLUMN updated_at TIMESTAMPTZ;
        ALTER TABLE line_bindings ADD COLUMN bound_at TIMESTAMPTZ;
        ALTER TABLE household_invitations ADD COLUMN created_at TIMESTAMPTZ;

        CREATE INDEX users_created ON users (created_at) WHERE created_at IS NOT NULL;
        CREATE INDEX households_created ON households (created_at) WHERE created_at IS NOT NULL;
        CREATE INDEX inventory_items_updated ON inventory_items (updated_at) WHERE updated_at IS NOT NULL;
        CREATE INDEX shopping_items_updated ON shopping_items (updated_at) WHERE updated_at IS NOT NULL;
        """;

    private const string Profiles = """
        ALTER TABLE users
            ADD COLUMN display_name TEXT,
            ADD COLUMN avatar_id TEXT NOT NULL DEFAULT 'onigiri'
                CHECK (avatar_id IN ('onigiri', 'milk', 'egg', 'tomato', 'cabbage'));
        ALTER TABLE household_members ADD COLUMN role_label TEXT;
        """;

    private static async Task ApplyVersion(NpgsqlConnection connection, NpgsqlTransaction transaction, int version, string sql)
    {
        await using var record = new NpgsqlCommand("""
            INSERT INTO schema_migrations (version) VALUES (@version)
            ON CONFLICT DO NOTHING RETURNING version;
            """, connection, transaction);
        record.Parameters.AddWithValue("version", version);
        if (await record.ExecuteScalarAsync() is null)
            return;

        await using var migrate = new NpgsqlCommand(sql, connection, transaction);
        await migrate.ExecuteNonQueryAsync();
    }

    private const string InitialSchema = """
        CREATE TABLE households (
            id UUID PRIMARY KEY,
            name TEXT NOT NULL
        );
        INSERT INTO households (id, name)
        VALUES ('00000000-0000-0000-0000-000000000001', '鮮日子');

        CREATE TABLE inventory_items (
            household_id UUID NOT NULL REFERENCES households(id) ON DELETE CASCADE,
            id TEXT NOT NULL,
            name TEXT NOT NULL,
            position INTEGER NOT NULL,
            expires_at JSONB,
            extra JSONB NOT NULL DEFAULT '{}'::jsonb,
            version BIGINT NOT NULL DEFAULT 1,
            PRIMARY KEY (household_id, id)
        );

        CREATE TABLE shopping_items (
            household_id UUID NOT NULL REFERENCES households(id) ON DELETE CASCADE,
            id TEXT NOT NULL,
            name TEXT NOT NULL,
            position INTEGER NOT NULL,
            completed JSONB,
            extra JSONB NOT NULL DEFAULT '{}'::jsonb,
            version BIGINT NOT NULL DEFAULT 1,
            PRIMARY KEY (household_id, id)
        );

        CREATE TABLE line_subscriptions (
            household_id UUID NOT NULL REFERENCES households(id) ON DELETE CASCADE,
            user_id TEXT NOT NULL,
            PRIMARY KEY (household_id, user_id)
        );

        CREATE TABLE line_notifications (
            household_id UUID NOT NULL REFERENCES households(id) ON DELETE CASCADE,
            day DATE NOT NULL,
            user_id TEXT NOT NULL,
            retry_key UUID NOT NULL,
            sent BOOLEAN NOT NULL DEFAULT FALSE,
            PRIMARY KEY (household_id, day, user_id)
        );
        """;

    private const string IdentitySchema = """
        CREATE TABLE users (
            id UUID PRIMARY KEY,
            google_sub TEXT NOT NULL UNIQUE,
            email TEXT NOT NULL,
            google_email_authoritative BOOLEAN NOT NULL DEFAULT FALSE
        );

        CREATE TABLE household_members (
            household_id UUID NOT NULL REFERENCES households(id) ON DELETE CASCADE,
            user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
            PRIMARY KEY (household_id, user_id)
        );
        CREATE UNIQUE INDEX household_single_owner ON household_members(household_id) WHERE role = 'owner';
        CREATE INDEX household_members_user ON household_members(user_id, household_id);

        CREATE TABLE legacy_household_claim (
            singleton BOOLEAN PRIMARY KEY CHECK (singleton),
            claimed BOOLEAN NOT NULL DEFAULT FALSE
        );
        INSERT INTO legacy_household_claim (singleton) VALUES (TRUE);

        CREATE TABLE app_sessions (
            token_hash BYTEA PRIMARY KEY,
            user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            expires_at TIMESTAMPTZ NOT NULL
        );
        CREATE INDEX app_sessions_user ON app_sessions(user_id);
        CREATE INDEX app_sessions_expiry ON app_sessions(expires_at);
        """;

    private const string InvitationSchema = """
        CREATE TABLE household_invitations (
            id UUID PRIMARY KEY,
            household_id UUID NOT NULL REFERENCES households(id) ON DELETE CASCADE,
            email TEXT NOT NULL,
            token_hash BYTEA NOT NULL UNIQUE,
            expires_at TIMESTAMPTZ NOT NULL,
            redeemed_at TIMESTAMPTZ,
            revoked_at TIMESTAMPTZ
        );
        CREATE INDEX household_invitations_household ON household_invitations(household_id, expires_at, id);
        """;

    private const string AttributionIndexes = """
        CREATE INDEX inventory_created_by ON inventory_items USING hash (lower(extra->>'createdBy'))
            WHERE extra->>'createdBy' IS NOT NULL;
        CREATE INDEX shopping_created_by ON shopping_items USING hash (lower(extra->>'createdBy'))
            WHERE extra->>'createdBy' IS NOT NULL;
        """;

    private const string LineHouseholdSchema = """
        CREATE TABLE line_binding_challenges (
            token_hash BYTEA PRIMARY KEY,
            household_id UUID NOT NULL,
            user_id UUID NOT NULL,
            expires_at TIMESTAMPTZ NOT NULL,
            FOREIGN KEY (household_id, user_id) REFERENCES household_members ON DELETE CASCADE
        );
        CREATE INDEX line_binding_challenge_membership ON line_binding_challenges(household_id, user_id, expires_at);

        CREATE TABLE line_bindings (
            line_user_id TEXT PRIMARY KEY,
            household_id UUID NOT NULL,
            user_id UUID NOT NULL,
            FOREIGN KEY (household_id, user_id) REFERENCES household_members ON DELETE CASCADE
        );
        CREATE INDEX line_binding_membership ON line_bindings(household_id, user_id);

        CREATE TABLE line_household_notifications (
            line_user_id TEXT NOT NULL,
            day DATE NOT NULL,
            household_id UUID NOT NULL,
            user_id UUID NOT NULL,
            message TEXT NOT NULL,
            sent BOOLEAN NOT NULL DEFAULT FALSE,
            PRIMARY KEY (line_user_id, day),
            FOREIGN KEY (household_id, user_id) REFERENCES household_members ON DELETE CASCADE
        );
        CREATE INDEX line_household_notification_membership ON line_household_notifications(household_id, user_id);
        """;

    private const string LineDeliveryAndInvitationPrivacy = """
        CREATE INDEX household_invitations_email ON household_invitations (lower(email));

        ALTER TABLE line_subscriptions
            ADD COLUMN rebind_sent BOOLEAN NOT NULL DEFAULT FALSE,
            ADD COLUMN rebind_started TIMESTAMPTZ,
            ADD COLUMN rebind_retry_key UUID NOT NULL DEFAULT gen_random_uuid();

        ALTER TABLE line_household_notifications
            ALTER COLUMN line_user_id TYPE BYTEA USING sha256(convert_to(line_user_id, 'UTF8')),
            ADD COLUMN disposition TEXT NOT NULL DEFAULT 'uncertain'
                CHECK (disposition IN ('ready', 'uncertain', 'rejected', 'sent')),
            ADD COLUMN retry_key UUID,
            ALTER COLUMN household_id DROP NOT NULL,
            ALTER COLUMN user_id DROP NOT NULL,
            DROP CONSTRAINT line_household_notifications_household_id_user_id_fkey,
            ADD FOREIGN KEY (household_id, user_id) REFERENCES household_members ON DELETE SET NULL;
        ALTER TABLE line_household_notifications RENAME COLUMN line_user_id TO recipient_hash;
        UPDATE line_household_notifications SET disposition = 'sent' WHERE sent;
        ALTER TABLE line_household_notifications DROP COLUMN sent;

        CREATE FUNCTION erase_detached_line_notification() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF NEW.household_id IS NULL THEN
                NEW.message = '';
            END IF;
            RETURN NEW;
        END;
        $$;
        CREATE TRIGGER erase_detached_line_notification
            BEFORE UPDATE OF household_id, user_id ON line_household_notifications
            FOR EACH ROW EXECUTE FUNCTION erase_detached_line_notification();
        """;

    // Personal MCP API tokens. Only the SHA-256 hash of a token is stored; the plaintext is
    // shown once when it is created. Removing the membership deletes its tokens, and token
    // verification also checks the membership live.
    private const string McpApiTokens = """
        CREATE TABLE mcp_api_tokens (
            id UUID PRIMARY KEY,
            token_hash BYTEA NOT NULL UNIQUE,
            token_prefix TEXT NOT NULL,
            name TEXT NOT NULL,
            household_id UUID NOT NULL,
            user_id UUID NOT NULL,
            created_at TIMESTAMPTZ NOT NULL,
            last_used_at TIMESTAMPTZ,
            revoked_at TIMESTAMPTZ,
            FOREIGN KEY (household_id, user_id) REFERENCES household_members ON DELETE CASCADE
        );
        CREATE INDEX mcp_api_tokens_membership ON mcp_api_tokens(household_id, user_id, created_at)
            WHERE revoked_at IS NULL;
        """;

    // OAuth 2.0 authorization server for MCP clients. Only SHA-256 hashes of codes, tokens and client secrets are
    // stored. Every code and token belongs to one membership, so removing the member, leaving, deleting the household
    // or deleting the account deletes them; a later rejoin cannot revive them. A grant_id ties together the code and
    // every access and refresh token issued from one authorization, so a whole family can be revoked at once.
    private const string OAuthSchema = """
        CREATE TABLE oauth_clients (
            client_id TEXT PRIMARY KEY,
            client_name TEXT NOT NULL,
            redirect_uris TEXT[] NOT NULL,
            token_endpoint_auth_method TEXT NOT NULL CHECK (token_endpoint_auth_method IN ('none', 'client_secret_post')),
            client_secret_hash BYTEA,
            created_at TIMESTAMPTZ NOT NULL,
            CHECK ((token_endpoint_auth_method = 'client_secret_post') = (client_secret_hash IS NOT NULL))
        );
        CREATE INDEX oauth_clients_created ON oauth_clients(created_at);

        CREATE TABLE oauth_authorization_codes (
            code_hash BYTEA PRIMARY KEY,
            grant_id UUID NOT NULL UNIQUE,
            client_id TEXT NOT NULL REFERENCES oauth_clients ON DELETE CASCADE,
            household_id UUID NOT NULL,
            user_id UUID NOT NULL,
            redirect_uri TEXT NOT NULL,
            code_challenge TEXT NOT NULL,
            code_challenge_method TEXT NOT NULL CHECK (code_challenge_method = 'S256'),
            scopes TEXT NOT NULL DEFAULT 'mcp',
            resource TEXT,
            created_at TIMESTAMPTZ NOT NULL,
            expires_at TIMESTAMPTZ NOT NULL,
            used_at TIMESTAMPTZ,
            FOREIGN KEY (household_id, user_id) REFERENCES household_members ON DELETE CASCADE
        );
        CREATE INDEX oauth_authorization_codes_membership ON oauth_authorization_codes(household_id, user_id);

        CREATE TABLE oauth_access_tokens (
            token_hash BYTEA PRIMARY KEY,
            grant_id UUID NOT NULL,
            client_id TEXT NOT NULL REFERENCES oauth_clients ON DELETE CASCADE,
            household_id UUID NOT NULL,
            user_id UUID NOT NULL,
            scopes TEXT NOT NULL DEFAULT 'mcp',
            resource TEXT,
            created_at TIMESTAMPTZ NOT NULL,
            expires_at TIMESTAMPTZ NOT NULL,
            last_used_at TIMESTAMPTZ,
            revoked_at TIMESTAMPTZ,
            FOREIGN KEY (household_id, user_id) REFERENCES household_members ON DELETE CASCADE
        );
        CREATE INDEX oauth_access_tokens_grant ON oauth_access_tokens(grant_id);
        CREATE INDEX oauth_access_tokens_membership ON oauth_access_tokens(household_id, user_id);

        CREATE TABLE oauth_refresh_tokens (
            token_hash BYTEA PRIMARY KEY,
            grant_id UUID NOT NULL,
            client_id TEXT NOT NULL REFERENCES oauth_clients ON DELETE CASCADE,
            household_id UUID NOT NULL,
            user_id UUID NOT NULL,
            scopes TEXT NOT NULL DEFAULT 'mcp',
            resource TEXT,
            created_at TIMESTAMPTZ NOT NULL,
            expires_at TIMESTAMPTZ NOT NULL,
            last_used_at TIMESTAMPTZ,
            rotated_at TIMESTAMPTZ,
            revoked_at TIMESTAMPTZ,
            FOREIGN KEY (household_id, user_id) REFERENCES household_members ON DELETE CASCADE
        );
        CREATE INDEX oauth_refresh_tokens_grant ON oauth_refresh_tokens(grant_id);
        CREATE INDEX oauth_refresh_tokens_membership ON oauth_refresh_tokens(household_id, user_id, expires_at)
            WHERE revoked_at IS NULL AND rotated_at IS NULL;
        """;
}
