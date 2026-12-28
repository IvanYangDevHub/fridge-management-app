using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Xunit;

namespace FreshDays.Tests;

/// <summary>Helpers shared by the system admin and activity time tests.</summary>
internal static class AdminTestKit
{
    public const string AdminEmail = "admin@gmail.com";

    /// <summary>Removes everything migration 10 added, turning a current database back into version 9.</summary>
    public const string DowngradeToVersion9 = """
        DROP TABLE admin_audit_logs;
        ALTER TABLE users DROP COLUMN created_at, DROP COLUMN last_active_at;
        ALTER TABLE households DROP COLUMN created_at, DROP COLUMN last_active_at;
        ALTER TABLE household_members DROP COLUMN joined_at;
        ALTER TABLE inventory_items DROP COLUMN created_at, DROP COLUMN updated_at;
        ALTER TABLE shopping_items DROP COLUMN created_at, DROP COLUMN updated_at;
        ALTER TABLE line_bindings DROP COLUMN bound_at;
        ALTER TABLE household_invitations DROP COLUMN created_at;
        DELETE FROM schema_migrations WHERE version = 10;
        """;

    public static Task<McpTestHarness> Harness() => McpTestHarness.Create(AdminEmail);

    public static Task<HttpClient> Admin(McpTestHarness harness) => harness.Browser("admin", AdminEmail);

    public static async Task<JsonElement> GetOk(HttpClient client, string path)
    {
        using var response = await client.GetAsync(path);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    public static async Task<HttpStatusCode> Status(HttpClient client, HttpMethod method, string path)
    {
        using var request = new HttpRequestMessage(method, path);
        using var response = await client.SendAsync(request);
        return response.StatusCode;
    }

    public static async Task<JsonElement> PostOk(HttpClient client, string path)
    {
        using var response = await client.PostAsync(path, null);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    public static async Task<JsonElement> AddInventory(HttpClient browser, Guid household, object item)
    {
        using var response = await browser.PostAsJsonAsync($"/api/households/{household}/inventory", item);
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    public static async Task<JsonElement> AddShopping(HttpClient browser, Guid household, string name, bool completed = false)
    {
        using var response = await browser.PostAsJsonAsync($"/api/households/{household}/shopping", new { name, completed });
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    public static async Task<JsonElement> Invite(HttpClient owner, Guid household, string email)
    {
        using var response = await owner.PostAsJsonAsync($"/api/households/{household}/invitations", new { email });
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    public static async Task<DateTimeOffset?> Time(McpTestHarness harness, string sql, params (string Name, object Value)[] parameters)
    {
        var value = await harness.Scalar<object>(sql, parameters);
        return value is DateTime time ? new DateTimeOffset(DateTime.SpecifyKind(time, DateTimeKind.Utc)) : null;
    }

    public static string[] Names(JsonElement element) => element.EnumerateObject().Select(property => property.Name).Order().ToArray();
}
