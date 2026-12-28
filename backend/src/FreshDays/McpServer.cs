using System.ComponentModel;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Mvc;
using ModelContextProtocol;
using ModelContextProtocol.Server;
using Npgsql;

namespace FreshDays;

internal static class McpServerSetup
{
    public const string Policy = "FreshDaysMcp";

    /// <summary>
    /// Request body cap for <c>/mcp</c>, tighter than Kestrel's 30 MB default. It leaves room for the largest item
    /// an agent may store even when the client escapes every non-ASCII character (which about doubles CJK text).
    /// </summary>
    public const long MaxRequestBytes = 4 * 1024 * 1024;

    public static void AddFreshDaysMcp(this IServiceCollection services)
    {
        services.AddHttpContextAccessor();
        services.AddSingleton<PersonalApiTokens>();
        services.AddSingleton<OAuthServer>();
        services.AddSingleton<IMcpAccessTokenResolver, McpCredentials>();
        services.AddAuthentication()
            .AddScheme<AuthenticationSchemeOptions, McpBearerHandler>(McpBearerHandler.SchemeName, _ => { });
        services.AddAuthorizationBuilder().AddPolicy(Policy, policy => policy
            .AddAuthenticationSchemes(McpBearerHandler.SchemeName)
            .RequireAuthenticatedUser()
            .RequireClaim(McpExecutionContext.ScopeClaim, McpExecutionContext.HouseholdScope));
        services.AddMcpServer(options => options.ServerInfo = new() { Name = "freshdays", Title = "鮮日子", Version = "1.0.0" })
            .WithHttpTransport(options => options.Stateless = true)
            .WithTools<FreshDaysMcpTools>();
    }

    public static void MapFreshDaysMcp(this WebApplication app, bool phaseTwo)
    {
        if (!phaseTwo)
            return;

        app.MapMcp(McpTokenEndpoints.McpEndpoint).RequireAuthorization(Policy)
            .WithMetadata(new RequestSizeLimitAttribute(MaxRequestBytes));
    }
}

/// <summary>
/// Daily inventory and shopping tools. The household always comes from the authenticated execution context;
/// permanent deletion, membership, invitations, household deletion and LINE binding are deliberately absent.
/// </summary>
[McpServerToolType]
internal sealed class FreshDaysMcpTools(IHttpContextAccessor http, NpgsqlDataSource source, TimeProvider clock)
{
    internal const string Locations = "fridge（冷藏）、freezer（冷凍）或 pantry（常溫）";

    [McpServerTool(Name = "list_inventory", ReadOnly = true, Idempotent = true, OpenWorld = false)]
    [Description("查詢目前家庭的冰箱庫存。預設只列出尚未用完的食材，可依存放位置、分類或名稱關鍵字篩選。")]
    public Task<JsonNode> ListInventory(
        [Description($"存放位置：{Locations}。")] string? storageLocation = null,
        [Description("分類，例如 vegetable、fruit、protein、dairy、staple、seasoning、other（不分大小寫）。")] string? category = null,
        [Description("名稱關鍵字（不分大小寫）。")] string? query = null,
        [Description("是否包含已用完（consumed）的食材，預設 false。")] bool includeConsumed = false,
        CancellationToken cancellationToken = default) =>
        Run(async (transaction, household, ct) => Listing(await new InventoryStore(transaction, household, clock.GetUtcNow(), ct)
            .List(new InventoryFilter(storageLocation, category, query, includeConsumed))), cancellationToken);

    [McpServerTool(Name = "list_expiring_items", ReadOnly = true, Idempotent = true, OpenWorld = false)]
    [Description("查詢已過期、今天到期與即將到期的食材（依台北時間）。每項包含 expiryStatus（expired/today/upcoming）與 daysUntilExpiry。")]
    public Task<JsonNode> ListExpiringItems(
        [Description("往後查詢的天數，0 到 365，預設 3。")] int days = 3,
        CancellationToken cancellationToken = default)
    {
        var today = DateOnly.FromDateTime(LineService.Taipei(clock.GetUtcNow()).DateTime);
        return Run(async (transaction, household, ct) =>
        {
            var listing = Listing(await new InventoryStore(transaction, household, clock.GetUtcNow(), ct).Expiring(today, days));
            listing["today"] = today.ToString("yyyy-MM-dd");
            listing["days"] = days;
            return listing;
        }, cancellationToken);
    }

    [McpServerTool(Name = "add_inventory_item", Destructive = false, OpenWorld = false)]
    [Description("新增食材。未提供時預設數量 1、單位「份」、存放位置 fridge、分類 other。")]
    public Task<JsonNode> AddInventoryItem(
        [Description("食材名稱（必填，最多 100 字）。")] string name,
        [Description("數量，必須大於 0。")] double? quantity = null,
        [Description("單位，例如 份、顆、瓶、盒。")] string? unit = null,
        [Description($"存放位置：{Locations}。")] string? storageLocation = null,
        [Description("分類，例如 vegetable、fruit、protein、dairy、staple、seasoning、other。")] string? category = null,
        [Description("到期日，格式 yyyy-MM-dd。")] string? expiresAt = null,
        CancellationToken cancellationToken = default) =>
        Run(async (transaction, household, ct) => Item(await new InventoryStore(transaction, household, clock.GetUtcNow(), ct)
            .Add(new InventoryDraft(name, quantity, unit, storageLocation, category, expiresAt))),
            cancellationToken);

    [McpServerTool(Name = "consume_inventory_item", Destructive = false, OpenWorld = false)]
    [Description("標記食材已用完，或扣減用掉的數量（扣到 0 以下即標記用完）。可提供 expectedVersion 做版本檢查，版本不符時回傳衝突錯誤。")]
    public Task<JsonNode> ConsumeInventoryItem(
        [Description("食材 id（從 list_inventory 取得）。")] string id,
        [Description("用掉的數量；省略則整項標記為已用完。")] double? quantity = null,
        [Description("預期的目前版本（version）；省略則不檢查。")] long? expectedVersion = null,
        CancellationToken cancellationToken = default) =>
        Run(async (transaction, household, ct) => Item(await new InventoryStore(transaction, household, clock.GetUtcNow(), ct)
            .Consume(id, quantity, expectedVersion)), cancellationToken);

    [McpServerTool(Name = "update_inventory_item", Destructive = false, Idempotent = true, OpenWorld = false)]
    [Description("更新食材資訊，只會修改有提供的欄位。必須提供目前的 version；版本不符時回傳衝突錯誤，請重新查詢後再試。")]
    public Task<JsonNode> UpdateInventoryItem(
        [Description("食材 id（從 list_inventory 取得）。")] string id,
        [Description("目前版本（version），用於樂觀鎖。")] long version,
        [Description("新名稱（最多 100 字）。")] string? name = null,
        [Description("新數量，必須大於 0。")] double? quantity = null,
        [Description("新單位。")] string? unit = null,
        [Description($"新存放位置：{Locations}。")] string? storageLocation = null,
        [Description("新分類。")] string? category = null,
        [Description("新到期日 yyyy-MM-dd；傳空字串可清除到期日。")] string? expiresAt = null,
        CancellationToken cancellationToken = default) =>
        Run(async (transaction, household, ct) => Item(await new InventoryStore(transaction, household, clock.GetUtcNow(), ct)
            .Change(id, version, new InventoryDraft(name, quantity, unit, storageLocation, category, expiresAt))),
            cancellationToken);

    [McpServerTool(Name = "list_shopping_items", ReadOnly = true, Idempotent = true, OpenWorld = false)]
    [Description("查詢目前家庭的採買清單，每項包含 completed（是否已買）與 version。")]
    public Task<JsonNode> ListShoppingItems(CancellationToken cancellationToken = default) =>
        Run(async (transaction, household, ct) => Listing(await ShoppingStore.Read(transaction, household, ct)),
            cancellationToken);

    [McpServerTool(Name = "add_shopping_item", Destructive = false, OpenWorld = false)]
    [Description("新增一個尚未購買的採買項目。")]
    public Task<JsonNode> AddShoppingItem(
        [Description("項目名稱（必填，最多 100 字）。")] string name,
        CancellationToken cancellationToken = default) =>
        Run(async (transaction, household, ct) => Item(await ShoppingStore.Create(transaction, household, name, clock.GetUtcNow(), ct)),
            cancellationToken);

    [McpServerTool(Name = "toggle_shopping_item", Destructive = false, OpenWorld = false)]
    [Description("標記採買項目已買或未買。省略 completed 時切換目前狀態。可提供 expectedVersion 做版本檢查。")]
    public Task<JsonNode> ToggleShoppingItem(
        [Description("採買項目 id（從 list_shopping_items 取得）。")] string id,
        [Description("true 為已買、false 為未買；省略則切換。")] bool? completed = null,
        [Description("預期的目前版本（version）；省略則不檢查。")] long? expectedVersion = null,
        CancellationToken cancellationToken = default) =>
        Run(async (transaction, household, ct) => Item(await ShoppingStore.Toggle(transaction, household, id, completed,
            expectedVersion, clock.GetUtcNow(), ct)), cancellationToken);

    [McpServerTool(Name = "suggest_inventory_defaults", ReadOnly = true, Idempotent = true, OpenWorld = false)]
    [Description("依品名推測入庫預設值：存放位置（location）、分類（category）、建議保存天數（shelfLifeDays）與到期日（expiresAt）。" +
        "依序採用：本家庭庫存中同名品項（含已用完，名稱去空白且不分大小寫）的最新一筆紀錄（source: history）、" +
        "台灣常見食材內建預設表（source: preset）；都找不到時回傳 fridge、other 且不猜日期（source: none）。" +
        "回傳 { count, suggestions }，suggestions 依輸入順序排列。")]
    public Task<JsonNode> SuggestInventoryDefaults(
        [Description("品名清單，1 到 50 個，每個都必須是非空白文字。")] string[] names,
        [Description("計算到期日的基準日，格式 yyyy-MM-dd；省略則用台北時間今天。")] string? baseDate = null,
        CancellationToken cancellationToken = default) =>
        Run(async (transaction, household, ct) =>
        {
            if (InventorySuggestions.Problem(names) is { } problem)
                throw new HouseholdDataException(problem);
            if (!InventorySuggestions.TryBaseDate(baseDate, clock, out var date))
                throw new HouseholdDataException("baseDate 必須是 yyyy-MM-dd 格式的有效日期。");

            var suggestions = InventorySuggestions.ToJson(
                await new InventoryStore(transaction, household, clock.GetUtcNow(), ct).Suggest(names, date));
            return new JsonObject { ["count"] = suggestions.Count, ["suggestions"] = suggestions };
        }, cancellationToken);

    [McpServerTool(Name = "convert_shopping_to_inventory", Destructive = true, OpenWorld = false)]
    [Description("把指定的採買項目（例如已買的項目）轉入庫存：每項一律新增為獨立的新庫存批次（不會合併既有同名食材），" +
        "並刪除對應的採買項目。未提供 location、category 或 expiresAt 時，自動套用 suggest_inventory_defaults 的推測結果" +
        "（以台北時間今天為基準）；未提供 name 時沿用採買項目名稱；數量預設 1、單位預設「份」。一次最多 50 項，全部成功才寫入；" +
        "任一採買項目不存在或版本不符時整批不轉入，並在錯誤訊息列出衝突的 shoppingItemId，請重新查詢採買清單後再試。" +
        "回傳 { createdInventoryItems, deletedShoppingItemIds }，皆依輸入順序。")]
    public Task<JsonNode> ConvertShoppingToInventory(
        [Description("要轉入庫存的採買項目，1 到 50 項，shoppingItemId 不可重複。")] McpConversionItem[] items,
        CancellationToken cancellationToken = default) =>
        Run(async (transaction, household, ct) =>
        {
            if (items?.Any(item => item is null) == true)
                throw new HouseholdDataException("items 的每一項都必須是含 shoppingItemId 的物件，不可為 null。");
            return await ShoppingConversion.Convert(transaction, household,
                items?.Select(item => item.ToConversion()).ToArray() ?? [], clock.GetUtcNow(), suggestMissing: true, ct);
        }, cancellationToken);

    private async Task<JsonNode> Run(Func<NpgsqlTransaction, Guid, CancellationToken, Task<JsonNode>> work,
        CancellationToken cancellationToken)
    {
        var context = McpExecutionContext.From(http.HttpContext!.User);
        try
        {
            return await HouseholdAccess.Run(source, context.Actor,
                (transaction, ct) => work(transaction, context.HouseholdId, ct), MembershipLost, cancellationToken);
        }
        catch (HouseholdDataException error)
        {
            throw new McpException(error.Message);
        }
    }

    private static JsonNode MembershipLost() =>
        throw new HouseholdDataException("這把 Token 的使用者已不是此家庭的成員。");

    private static JsonNode Item(string json) => JsonNode.Parse(json)!;

    private static JsonObject Listing(string json)
    {
        var items = JsonNode.Parse(json)!.AsArray();
        return new JsonObject { ["count"] = items.Count, ["items"] = items };
    }
}

/// <summary>One item of <c>convert_shopping_to_inventory</c>; omitted fields are filled in by the tool.</summary>
internal sealed class McpConversionItem
{
    [Description("採買項目 id（從 list_shopping_items 取得）。")]
    public required string ShoppingItemId { get; init; }

    [Description("預期的採買項目版本（version）；省略則使用目前版本、不檢查。")]
    public long? ShoppingItemVersion { get; init; }

    [Description("庫存名稱（最多 100 字）；省略則沿用採買項目名稱。")]
    public string? Name { get; init; }

    [Description($"存放位置：{FreshDaysMcpTools.Locations}；省略則套用推測結果。")]
    public string? Location { get; init; }

    [Description("分類，例如 vegetable、fruit、protein、dairy、staple、seasoning、other；省略則套用推測結果。")]
    public string? Category { get; init; }

    /// <summary>Kept as raw JSON so an explicit null (no expiry date) differs from an omitted value.</summary>
    [Description("到期日 yyyy-MM-dd（字串）；省略則套用推測結果，明確傳 null 表示不設到期日。")]
    public JsonElement ExpiresAt { get; init; }

    [Description("數量，必須大於 0；省略為 1。")]
    public double? Quantity { get; init; }

    [Description("單位，例如 份、顆、瓶、盒；省略為「份」。")]
    public string? Unit { get; init; }

    /// <summary>Maps the tool input; an <c>expiresAt</c> that is neither a string nor null is rejected.</summary>
    public ShoppingConversionItem ToConversion() => new(ShoppingItemId, ShoppingItemVersion, Name, Quantity, Unit, Location,
        Category, ExpiresAt.ValueKind switch
        {
            JsonValueKind.String => ExpiresAt.GetString(),
            JsonValueKind.Null or JsonValueKind.Undefined => null,
            _ => throw new HouseholdDataException(InventoryRules.Explain("expiresAt")),
        }, ExpiresAtGiven: ExpiresAt.ValueKind != JsonValueKind.Undefined);
}
