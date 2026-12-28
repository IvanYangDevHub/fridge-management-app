using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Npgsql;
using Xunit;

namespace FreshDays.Tests;

public sealed partial class MembershipApiTests
{
    private const string ProfilePath = "/api/auth/profile";
    private const string SessionPath = "/api/auth/session";

    // Limits count Unicode code points; each emoji is one code point but two UTF-16 chars.
    private static string Emoji(int count, string emoji = "🍙") => string.Concat(Enumerable.Repeat(emoji, count));

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ProfileMigrationPreservesMembershipAndDefaultsOnFreshAndVersionEightDatabases(bool upgrade)
    {
        await using var database = new PostgresTestDatabase();
        await database.Initialize();
        await using var source = NpgsqlDataSource.Create(database.IsolatedConnectionString);
        await PostgresMigrations.Apply(source);
        if (upgrade)
        {
            await using var downgrade = source.CreateCommand("""
                ALTER TABLE users DROP COLUMN display_name, DROP COLUMN avatar_id;
                ALTER TABLE household_members DROP COLUMN role_label;
                DELETE FROM schema_migrations WHERE version = 9;
                """);
            await downgrade.ExecuteNonQueryAsync();
        }

        await using var seed = source.CreateCommand("""
            INSERT INTO users (id, google_sub, email) VALUES ('11111111-1111-1111-1111-111111111111', 'sub', 'a@example.com');
            INSERT INTO households (id, name) VALUES ('22222222-2222-2222-2222-222222222222', 'Home');
            INSERT INTO household_members (household_id, user_id, role)
            VALUES ('22222222-2222-2222-2222-222222222222', '11111111-1111-1111-1111-111111111111', 'owner');
            """);
        await seed.ExecuteNonQueryAsync();
        await PostgresMigrations.Apply(source);
        await PostgresMigrations.Apply(source);
        await using var check = source.CreateCommand("""
            SELECT count(*) FROM users u JOIN household_members m ON u.id = m.user_id
            JOIN households h ON h.id = m.household_id WHERE u.google_sub = 'sub' AND u.email = 'a@example.com'
            AND h.name = 'Home' AND m.role = 'owner' AND display_name IS NULL AND avatar_id = 'onigiri'
            AND role_label IS NULL AND (SELECT max(version) FROM schema_migrations) = 10;
            """);
        Assert.Equal(1L, await check.ExecuteScalarAsync());
        await using var invalid = source.CreateCommand("UPDATE users SET avatar_id = 'Milk'");
        Assert.Equal(PostgresErrorCodes.CheckViolation,
            (await Assert.ThrowsAsync<PostgresException>(() => invalid.ExecuteNonQueryAsync())).SqlState);
    }

    [Fact]
    public async Task GoogleInitializesNamesWithoutSplittingPairsAndSessionReflectsEdits()
    {
        await using var app = await TestApp.Start();
        using var client = app.Browser();
        var prefix = new string('王', 39);
        foreach (var (subject, name, expected) in new (string, string?, string)[]
        {
            ("missing", null, "missing"), ("blank", "   ", "blank"), ("nul", "a\0b", "nul"),
            ("pair", prefix + "🍙", prefix + "🍙"), ("long", prefix + "小明", prefix + "小"),
            ("emoji", "a" + Emoji(40) + " ", "a" + Emoji(39)), ("exact", Emoji(40), Emoji(40)),
            ("x" + Emoji(40), null, "x" + Emoji(39)), ("y" + Emoji(39), null, "y" + Emoji(39)),
            ("@empty", null, "User"), ("person", " 小明 ", "小明")
        })
        {
            var login = await app.Login(client, subject, name);
            Assert.Equal(expected, login.GetProperty("displayName").GetString());
            Assert.Equal("onigiri", login.GetProperty("avatarId").GetString());
            Assert.Equal(expected, (await client.GetFromJsonAsync<JsonElement>(SessionPath)).GetProperty("displayName").GetString());
        }

        var home = await CreateHousehold(client, "Home");
        await using var source = NpgsqlDataSource.Create(app.ConnectionString);
        await using var clear = source.CreateCommand("UPDATE users SET display_name = NULL WHERE google_sub = 'person'");
        Assert.Equal(1, await clear.ExecuteNonQueryAsync());
        var session = await client.GetFromJsonAsync<JsonElement>(SessionPath);
        Assert.Equal("person", session.GetProperty("displayName").GetString());
        Assert.Equal("person", (await client.GetFromJsonAsync<JsonElement>(home + "/members"))[0].GetProperty("displayName").GetString());
        Assert.Equal("補名", (await app.Login(client, "person", "補名")).GetProperty("displayName").GetString());

        foreach (var avatarId in new[] { "onigiri", "egg", "tomato", "cabbage", "milk" })
        {
            var name = avatarId == "milk" ? prefix + "明" : "明";
            var profile = await PutOk(client, ProfilePath, new { displayName = $"  {name} ", avatarId });
            Assert.Equal(session.GetProperty("userId").GetGuid(), profile.GetProperty("id").GetGuid());
            Assert.Equal("person@gmail.com", profile.GetProperty("email").GetString());
            Assert.Equal(name, profile.GetProperty("displayName").GetString());
            Assert.Equal(avatarId, profile.GetProperty("avatarId").GetString());
        }
        foreach (var result in new[] { await app.Login(client, "person", "新名"), await client.GetFromJsonAsync<JsonElement>(SessionPath) })
        {
            Assert.Equal(prefix + "明", result.GetProperty("displayName").GetString());
            Assert.Equal("milk", result.GetProperty("avatarId").GetString());
            Assert.Equal(6, result.EnumerateObject().Count());
        }

        var emojiName = Emoji(20) + new string('明', 20);
        Assert.Equal(emojiName, (await PutOk(client, ProfilePath, new { displayName = emojiName, avatarId = "egg" }))
            .GetProperty("displayName").GetString());
        Assert.Equal(emojiName, (await client.GetFromJsonAsync<JsonElement>(SessionPath)).GetProperty("displayName").GetString());
        Assert.Equal(emojiName, (await client.GetFromJsonAsync<JsonElement>(home + "/members"))[0].GetProperty("displayName").GetString());
    }

    [Fact]
    public async Task ProfileRequiresValidFieldsAndSameOriginSession()
    {
        await using var app = await TestApp.Start();
        using var anonymous = app.Browser();
        using var client = await app.SignIn("person");
        var valid = new { displayName = "明", avatarId = "milk" };
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.PutAsJsonAsync(ProfilePath, valid)).StatusCode);
        foreach (var body in new object[] { new { avatarId = "milk" }, new { displayName = "A" },
            new { displayName = (string?)null, avatarId = "milk" }, new { displayName = "A", avatarId = (string?)null },
            new { displayName = 1, avatarId = "milk" }, new { displayName = "A", avatarId = true },
            valid with { displayName = " " }, valid with { displayName = "x\0" }, valid with { displayName = new string('a', 41) },
            valid with { displayName = Emoji(41) }, valid with { displayName = Emoji(20) + new string('明', 21) },
            valid with { avatarId = "Milk" }, valid with { avatarId = "milk\0" }, valid with { avatarId = "rice" } })
            Assert.Equal(HttpStatusCode.BadRequest, (await client.PutAsJsonAsync(ProfilePath, body)).StatusCode);

        client.DefaultRequestHeaders.Add("Sec-Fetch-Site", "cross-site");
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.PutAsJsonAsync(ProfilePath, valid)).StatusCode);
    }

    private static async Task<JsonElement> PutOk(HttpClient client, string path, object body)
    {
        using var response = await client.PutAsJsonAsync(path, body);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    [Fact]
    public async Task OnlyOwnersCanRenameAndAllMembersSeeTheChange()
    {
        await using var app = await TestApp.Start();
        using var owner = await app.SignIn("owner");
        using var member = await app.SignIn("member");
        using var anonymous = app.Browser();
        var home = await CreateHousehold(owner, "Home");
        var valid = new { name = "家" };
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.PutAsJsonAsync(home, valid)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await member.PutAsJsonAsync(home, valid)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await owner.PutAsJsonAsync($"/api/households/{Guid.NewGuid()}", valid)).StatusCode);
        await Admit(owner, member, home, "member");
        Assert.Equal(HttpStatusCode.Forbidden, (await member.PutAsJsonAsync(home, valid)).StatusCode);
        foreach (var name in new[] { null, " ", "a\0", new string('a', 101), Emoji(101, "🏠"), Emoji(50, "🏠") + new string('家', 51) })
        {
            Assert.Equal(HttpStatusCode.BadRequest, (await owner.PutAsJsonAsync(home, new { name })).StatusCode);
            Assert.Equal(HttpStatusCode.BadRequest, (await owner.PostAsJsonAsync("/api/households", new { name })).StatusCode);
        }
        Assert.Single((await owner.GetFromJsonAsync<JsonElement>("/api/households")).EnumerateArray());
        var emojiName = Emoji(50, "🏠") + new string('家', 50);
        using (var created = await owner.PostAsJsonAsync("/api/households", new { name = $" {emojiName} " }))
        {
            Assert.Equal(HttpStatusCode.Created, created.StatusCode);
            Assert.Equal(emojiName, (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("name").GetString());
        }
        foreach (var name in new[] { "家", new string('家', 100), Emoji(100, "🏠"), emojiName })
        {
            var renamed = await PutOk(owner, home, new { name = $" {name} " });
            Assert.Equal(home, "/api/households/" + renamed.GetProperty("id").GetGuid());
            Assert.Equal("owner", renamed.GetProperty("role").GetString());
            Assert.Equal(name, renamed.GetProperty("name").GetString());
            Assert.Equal(name, (await member.GetFromJsonAsync<JsonElement>("/api/households"))[0].GetProperty("name").GetString());
        }
    }

    [Fact]
    public async Task LabelsArePrivateToOneMembershipAndRosterIsReadableByEveryMember()
    {
        await using var app = await TestApp.Start();
        using var owner = await app.SignIn("owner");
        using var member = await app.SignIn("member");
        using var anonymous = app.Browser();
        var home = await CreateHousehold(owner, "Home");
        var other = await CreateHousehold(member, "Other");
        var roster = home + "/members";
        var me = roster + "/me";
        var valid = new { roleLabel = " 爸爸 " };
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.PutAsJsonAsync(me, valid)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.GetAsync(roster)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await member.GetAsync(roster)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await member.PutAsJsonAsync(me, valid)).StatusCode);
        await Admit(owner, member, home, "member");
        await PutOk(member, ProfilePath, new { displayName = "小明", avatarId = "egg" });
        await PutOk(owner, me, new { roleLabel = "媽媽" });
        foreach (var body in new object[] { new { roleLabel = true }, new { roleLabel = "x\0" }, new { roleLabel = new string('a', 21) },
            new { roleLabel = Emoji(21, "🥛") }, new { roleLabel = Emoji(10, "🥛") + new string('爸', 11) } })
            Assert.Equal(HttpStatusCode.BadRequest, (await member.PutAsJsonAsync(me, body)).StatusCode);
        foreach (var max in new[] { new string('爸', 20), Emoji(20, "🥛"), Emoji(10, "🥛") + new string('爸', 10) })
            Assert.Equal(max, (await PutOk(member, me, new { roleLabel = $" {max} " })).GetProperty("roleLabel").GetString());
        var updated = await PutOk(member, me, valid);
        Assert.Equal(await UserId(member), updated.GetProperty("userId").GetGuid());
        Assert.Equal("member", updated.GetProperty("role").GetString());
        Assert.Equal("爸爸", updated.GetProperty("roleLabel").GetString());
        Assert.Equal("小明", updated.GetProperty("displayName").GetString());
        Assert.Equal("egg", updated.GetProperty("avatarId").GetString());
        Assert.Equal("member@gmail.com", updated.GetProperty("email").GetString());
        Assert.Equal(6, updated.EnumerateObject().Count());
        foreach (var viewer in new[] { owner, member })
        {
            var entries = await viewer.GetFromJsonAsync<JsonElement>(roster);
            Assert.Equal("媽媽", entries[0].GetProperty("roleLabel").GetString());
            Assert.True(JsonElement.DeepEquals(updated, entries[1]));
        }
        Assert.Equal(JsonValueKind.Null, (await member.GetFromJsonAsync<JsonElement>(other + "/members"))[0].GetProperty("roleLabel").ValueKind);
        foreach (var clear in new object[] { new { }, new { roleLabel = (string?)null }, new { roleLabel = "" }, new { roleLabel = " " } })
        {
            await PutOk(member, me, valid);
            Assert.Equal(JsonValueKind.Null, (await PutOk(member, me, clear)).GetProperty("roleLabel").ValueKind);
            Assert.Equal(JsonValueKind.Null, (await owner.GetFromJsonAsync<JsonElement>(roster))[1].GetProperty("roleLabel").ValueKind);
        }
    }

    [Fact]
    public async Task ProfileUpdateCannotReportSuccessWhenNoAccountWasUpdated()
    {
        await using var app = await TestApp.Start();
        using var client = await app.SignIn("person");
        await using var source = NpgsqlDataSource.Create(app.ConnectionString);
        // Simulate a zero-row UPDATE after authentication without racing two requests.
        await using var command = source.CreateCommand("""
            CREATE FUNCTION skip_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
            CREATE TRIGGER skip_update BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION skip_update();
            """);
        await command.ExecuteNonQueryAsync();
        var response = await client.PutAsJsonAsync(ProfilePath, new { displayName = "A", avatarId = "milk" });
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }
}
