using System.Globalization;
using System.Text.Json.Nodes;
using Npgsql;

namespace FreshDays;

/// <summary>A guessed storage location, category and expiry date for a food name.</summary>
/// <param name="Source">
/// <c>history</c> when the household stored the same food before, <c>preset</c> when a built-in Taiwanese grocery
/// rule matched, or <c>none</c> when nothing matched and no date is guessed.
/// </param>
internal sealed record InventorySuggestion(string Name, string Location, string Category, int? ShelfLifeDays,
    string? ExpiresAt, string Source);

/// <summary>
/// Guesses inventory defaults from the household's own records first, then from the built-in preset table, without
/// any external service. Shared by the REST API, MCP tools and the shopping-to-inventory conversion.
/// </summary>
internal static class InventorySuggestions
{
    public const int MaxNames = 50;

    /// <summary>A history record's shelf life is trusted only inside this range of days.</summary>
    public const int MaxHistoryShelfLifeDays = 730;

    /// <summary>Today in Taipei, the date the household app and expiry reminders use.</summary>
    public static DateOnly Today(TimeProvider clock) => DateOnly.FromDateTime(LineService.Taipei(clock.GetUtcNow()).DateTime);

    /// <summary>
    /// Reads an optional yyyy-MM-dd base date for expiry dates; an omitted one means today in Taipei.
    /// Returns false when the text is not a valid date.
    /// </summary>
    public static bool TryBaseDate(string? text, TimeProvider clock, out DateOnly date)
    {
        date = Today(clock);
        return text is null || DateOnly.TryParseExact(text, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out date);
    }

    /// <summary>Returns why a list of names cannot be looked up, or null when it is usable.</summary>
    public static string? Problem(IReadOnlyList<string?>? names) =>
        names is not { Count: > 0 and <= MaxNames } ? $"names 必須包含 1 到 {MaxNames} 個品名。"
        : names.Any(name => string.IsNullOrWhiteSpace(name) || name.Contains('\0')) ? "names 的每個品名都必須是非空白文字。"
        : null;

    /// <summary>Suggests defaults for each name, in input order. Names must satisfy <see cref="Problem"/>.</summary>
    public static async Task<IReadOnlyList<InventorySuggestion>> Suggest(NpgsqlTransaction transaction, Guid householdId,
        IReadOnlyList<string> names, DateOnly baseDate, CancellationToken cancellationToken)
    {
        var history = await History(transaction, householdId, names, cancellationToken);
        return names.Select((name, index) => history.TryGetValue(index + 1, out var record)
            ? FromHistory(name, record, baseDate)
            : FromPreset(name, baseDate)).ToArray();
    }

    /// <summary>The suggestions as the JSON the REST API and MCP tools return.</summary>
    public static JsonArray ToJson(IEnumerable<InventorySuggestion> suggestions) => new(suggestions.Select(suggestion =>
        (JsonNode)new JsonObject
        {
            ["name"] = suggestion.Name,
            ["location"] = suggestion.Location,
            ["category"] = suggestion.Category,
            ["shelfLifeDays"] = suggestion.ShelfLifeDays,
            ["expiresAt"] = suggestion.ExpiresAt,
            ["source"] = suggestion.Source,
        }).ToArray());

    private static InventorySuggestion FromHistory(string name, HistoryRecord record, DateOnly baseDate)
    {
        var days = record.ShelfLifeDays;
        return new InventorySuggestion(name, record.Location, record.Category, days, Date(baseDate, days), "history");
    }

    private static InventorySuggestion FromPreset(string name, DateOnly baseDate) =>
        InventoryPresets.Match(name) is { } preset
            ? new InventorySuggestion(name, preset.Location, preset.Category, preset.Days, Date(baseDate, preset.Days), "preset")
            : new InventorySuggestion(name, "fridge", "other", null, null, "none");

    /// <summary>
    /// The base date plus the shelf life, or null when there is no shelf life or the sum is past
    /// <see cref="DateOnly.MaxValue"/> (a base date near 9999-12-31); the shelf life itself is still suggested.
    /// </summary>
    private static string? Date(DateOnly baseDate, int? days) =>
        days is { } value && value <= DateOnly.MaxValue.DayNumber - baseDate.DayNumber
            ? baseDate.AddDays(value).ToString("yyyy-MM-dd", CultureInfo.InvariantCulture)
            : null;

    /// <summary>
    /// Every character .NET's <see cref="string.Trim()"/> removes (<see cref="char.IsWhiteSpace(char)"/>, e.g. NBSP and
    /// the ideographic space), so stored names are trimmed in SQL exactly like the input names are trimmed here.
    /// </summary>
    internal static readonly string Whitespace = new(Enumerable.Range(0, char.MaxValue + 1)
        .Select(code => (char)code).Where(char.IsWhiteSpace).ToArray());

    /// <summary>
    /// Finds, for each input position, the household's latest item (consumed ones included) with the same trimmed
    /// (see <see cref="Whitespace"/>) name, compared case-insensitively by PostgreSQL's <c>lower</c> on both sides. Each
    /// distinct lowered name is looked up once and its pick shared by every position holding it, so repeated names do
    /// not repeat the scan of the household's history. Latest means the newest <c>createdAt</c> instant as read by
    /// <see cref="CreatedAt"/>, so offsets are compared by the moment they name; items whose <c>createdAt</c> is missing
    /// or invalid come last, and ties keep the database's id order. Candidates are compared here rather than cast in
    /// SQL, where an invalid text would abort the query and PostgreSQL's looser timestamp input would disagree with
    /// <see cref="ShelfLife"/>.
    /// </summary>
    private static async Task<Dictionary<long, HistoryRecord>> History(NpgsqlTransaction transaction, Guid householdId,
        IReadOnlyList<string> names, CancellationToken cancellationToken)
    {
        await using var command = new NpgsqlCommand("""
            SELECT position, lower(name) FROM unnest(@names::text[]) WITH ORDINALITY AS input(name, position);
            SELECT input.key,
                   CASE WHEN item.extra->>'location' IN ('fridge', 'freezer', 'pantry') THEN item.extra->>'location' END,
                   CASE WHEN jsonb_typeof(item.extra->'category') = 'string' THEN item.extra->>'category' END,
                   CASE WHEN jsonb_typeof(item.expires_at) = 'string' THEN item.expires_at #>> '{}' END,
                   CASE WHEN jsonb_typeof(item.extra->'createdAt') = 'string' THEN item.extra->>'createdAt' END
            FROM (SELECT DISTINCT lower(name) AS key FROM unnest(@names::text[]) AS input(name)) AS input
            JOIN inventory_items item
              ON item.household_id = @household
             AND lower(btrim(item.name, @whitespace)) = input.key
            ORDER BY item.id;
            """, transaction.Connection, transaction);
        command.Parameters.AddWithValue("household", householdId);
        command.Parameters.AddWithValue("whitespace", Whitespace);
        command.Parameters.AddWithValue("names", names.Select(name => name.Trim()).ToArray());
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        var keys = new Dictionary<long, string>();
        while (await reader.ReadAsync(cancellationToken))
            keys[reader.GetInt64(0)] = reader.GetString(1);

        await reader.NextResultAsync(cancellationToken);
        var latest = new Dictionary<string, (DateTimeOffset? Created, HistoryRecord Record)>(StringComparer.Ordinal);
        while (await reader.ReadAsync(cancellationToken))
        {
            var key = reader.GetString(0);
            var createdAt = reader.IsDBNull(4) ? null : reader.GetString(4);
            var created = CreatedAt(createdAt);
            // Rows arrive in id order, so only a strictly newer instant replaces the current pick.
            if (latest.TryGetValue(key, out var current) &&
                (created is not { } instant || current.Created is { } best && instant <= best))
                continue;
            var category = reader.IsDBNull(2) ? null : reader.GetString(2);
            latest[key] = (created, new HistoryRecord(
                reader.IsDBNull(1) ? "fridge" : reader.GetString(1),
                string.IsNullOrWhiteSpace(category) ? "other" : category,
                ShelfLife(reader.IsDBNull(3) ? null : reader.GetString(3), createdAt)));
        }
        return keys.Where(pair => latest.ContainsKey(pair.Value))
            .ToDictionary(pair => pair.Key, pair => latest[pair.Value].Record);
    }

    /// <summary>
    /// The moment an item was added, or null when <paramref name="createdAt"/> is missing or invalid. It must start with
    /// an explicit yyyy-MM-dd date: a time-only text would otherwise be dated today. Text without an offset is UTC, like
    /// the frontend's ISO strings.
    /// </summary>
    internal static DateTimeOffset? CreatedAt(string? createdAt) =>
        createdAt is { Length: >= 10 } &&
        DateOnly.TryParseExact(createdAt.AsSpan(0, 10), "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _) &&
        DateTimeOffset.TryParse(createdAt, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var created)
            ? created
            : null;

    /// <summary>
    /// Days from the Taipei date an item was added (see <see cref="CreatedAt"/>) to its expiry date, or null when
    /// either date is missing or invalid, the creation moment has no Taipei date before <see cref="DateTime.MaxValue"/>,
    /// or the span falls outside 1 to <see cref="MaxHistoryShelfLifeDays"/> days.
    /// </summary>
    internal static int? ShelfLife(string? expiresAt, string? createdAt)
    {
        if (!DateOnly.TryParseExact(expiresAt, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var expiry) ||
            CreatedAt(createdAt) is not { } created ||
            created.UtcTicks > DateTime.MaxValue.Ticks - TaipeiOffset.Ticks)
            return null;

        var days = expiry.DayNumber - DateOnly.FromDateTime(LineService.Taipei(created).DateTime).DayNumber;
        return days is >= 1 and <= MaxHistoryShelfLifeDays ? days : null;
    }

    private static readonly TimeSpan TaipeiOffset = TimeSpan.FromHours(8);

    private sealed record HistoryRecord(string Location, string Category, int? ShelfLifeDays);
}

/// <summary>A built-in shelf-life hint for foods whose name contains <paramref name="Keyword"/>.</summary>
/// <param name="EndsWord">
/// The keyword only matches where no other Chinese character follows it, so the bare 蛋 (egg) matches 洗選蛋 or
/// 蛋 10入 but not 蛋黃酥 or 蛋包飯, whose food word comes after it.
/// </param>
internal sealed record InventoryPreset(string Keyword, string Location, string Category, int Days, bool EndsWord = false);

/// <summary>
/// Everyday Taiwanese groceries with typical home storage. Categories are the household app's own
/// (vegetable, fruit, protein, dairy, staple, seasoning, other); drinks have no category of their own and use other.
/// </summary>
internal static class InventoryPresets
{
    private const string Fridge = "fridge", Freezer = "freezer", Pantry = "pantry", Frozen = "冷凍", Egg = "蛋";
    private const int FrozenDays = 90, FreshNoodleDays = 3, PreparedDays = 2;

    /// <summary>
    /// The generic rule for a name saying only 冷凍 (frozen). It describes storage rather than a food, so it is used
    /// only when no food rule matches (see <see cref="Match"/>).
    /// </summary>
    private static readonly InventoryPreset FrozenFood = new(Frozen, Freezer, "other", FrozenDays);

    /// <summary>
    /// Shelf-stable noodle keywords that a fresh or chilled label (see <see cref="FreshLabels"/>) overrides. Rice
    /// noodles (米粉) and glass noodles (冬粉) are sold chilled as well as dried, so they are included. 乾麵 is not a
    /// dry-goods keyword at all: in Taiwan it usually names a cooked dish such as 麻醬乾麵, so it falls to the generic
    /// 麵 rule's short fridge default.
    /// </summary>
    private static readonly string[] DryNoodles = ["麵條", "麵線", "泡麵", "義大利麵", "pasta", "米粉", "冬粉", "rice noodle"];

    /// <summary>
    /// Shelf-stable starches that become a cooked dish (see <see cref="Prepared"/>) when the name says it is cooked or
    /// names another perishable food before them, as in 炒米粉, 蚵仔麵線, 牛肉米粉 or chicken rice. Instant noodles are
    /// left out: their packs are named after a flavour (牛肉泡麵) and stay dry goods.
    /// </summary>
    private static readonly string[] PreparedStarches =
        ["麵條", "麵線", "義大利麵", "pasta", "米粉", "冬粉", "rice noodle", "白米", "糙米", "米", "rice"];

    /// <summary>
    /// Labels marking noodles as fresh or chilled, so 生麵條 or 冷藏米粉 keep only <see cref="FreshNoodleDays"/> days
    /// in the fridge instead of the dry noodles' months in the pantry.
    /// </summary>
    private static readonly string[] FreshLabels = ["生鮮", "新鮮", "冷藏", "鮮麵", "生麵", "濕麵", "fresh", "chilled"];

    /// <summary>Labels marking a starch as cooked, so 炒米粉 or cooked pasta is a dish, not dry goods.</summary>
    private static readonly string[] CookedLabels =
        ["炒", "煮", "熟", "拌", "滷", "湯", "羹", "燴", "焗", "cooked", "fried", "boiled", "steamed", "leftover"];

    /// <summary>
    /// Words that negate a following 冷凍, as in 雞胸肉（非冷凍）, 鮮奶（不可冷凍） or 請勿冷凍; such a 冷凍 is not a
    /// freezer instruction. 請勿 and 避免 end with 勿 and 免 and need no entry of their own.
    /// </summary>
    internal static readonly string[] FrozenNegations =
        ["非", "不", "勿", "免", "未", "別", "不可", "不能", "不宜", "不需", "不須", "不要", "不用", "不必", "無需", "無須", "毋需", "毋須", "禁止"];

    public static readonly IReadOnlyList<InventoryPreset> All =
    [
        // Frozen foods.
        .. Rules(Freezer, "staple", 90, "冷凍水餃", "水餃", "餃子", "鍋貼", "湯圓", "烏龍麵", "蔥油餅", "蔥抓餅", "蛋餅皮"),
        .. Rules(Freezer, "protein", 90, "火鍋料", "魚丸", "貢丸", "花枝丸", "蛋餃", "燕餃", "魚餃", "蝦餃", "甜不辣"),
        .. Rules(Freezer, "dairy", 180, "冰淇淋", "冰棒", "雪糕", "ice cream"),
        FrozenFood,
        // Dairy.
        .. Rules(Fridge, "dairy", 7, "鮮奶", "牛奶", "鮮乳", "牛乳", "milk"),
        .. Rules(Fridge, "dairy", 14, "優格", "優酪乳", "yogurt"),
        .. Rules(Fridge, "dairy", 30, "起司", "起士", "乳酪", "奶油", "cheese", "butter"),
        // Eggs, tofu and soy milk.
        .. Rules(Fridge, "protein", 21, "雞蛋", "鴨蛋", "鵝蛋", "皮蛋", "鹹蛋", "egg"),
        new(Egg, Fridge, "protein", 21, EndsWord: true),
        // Cooked eggs keep only a few days, far shorter than raw ones.
        .. Rules(Fridge, "protein", 5, "茶葉蛋", "滷蛋", "鐵蛋", "水煮蛋", "溫泉蛋", "溏心蛋", "糖心蛋", "半熟蛋", "荷包蛋",
            "煎蛋", "蒸蛋", "厚蛋燒", "玉子燒", "boiled egg", "tea egg"),
        .. Rules(Fridge, "protein", 2, "茶碗蒸"),
        .. Rules(Fridge, "protein", 3, "豆腐", "tofu"),
        .. Rules(Fridge, "protein", 5, "豆漿", "豆干", "豆皮"),
        // Leafy greens.
        .. Rules(Fridge, "vegetable", 3, "青江菜", "菠菜", "空心菜", "地瓜葉", "油菜", "小白菜", "大陸妹", "A菜",
            "萵苣", "生菜", "莧菜", "茼蒿", "芥藍", "青菜", "韭菜", "豆芽", "九層塔", "蒜苗", "青蒜"),
        .. Rules(Fridge, "vegetable", 7, "高麗菜", "大白菜", "花椰菜", "青花菜", "蔥", "青椒", "甜椒", "番茄", "蕃茄"),
        // Roots, gourds and other vegetables.
        .. Rules(Fridge, "vegetable", 5, "小黃瓜", "黃瓜", "絲瓜", "茄子", "玉米", "菇", "四季豆", "秋葵", "eggplant",
            "pea"),
        .. Rules(Fridge, "vegetable", 14, "紅蘿蔔", "胡蘿蔔", "白蘿蔔", "蘿蔔", "苦瓜", "冬瓜", "山藥", "牛蒡", "薑"),
        .. Rules(Pantry, "vegetable", 21, "地瓜", "芋頭"),
        .. Rules(Pantry, "vegetable", 30, "馬鈴薯", "洋蔥", "南瓜", "蒜", "紅蔥頭"),
        // Fruit.
        .. Rules(Fridge, "fruit", 3, "草莓", "櫻桃", "藍莓"),
        .. Rules(Fridge, "fruit", 5, "葡萄", "西瓜", "鳳梨", "木瓜", "芒果", "荔枝", "龍眼", "桃子", "水蜜桃"),
        .. Rules(Fridge, "fruit", 7, "芭樂", "蓮霧", "水梨", "梨", "水果"),
        .. Rules(Fridge, "fruit", 14, "蘋果", "橘子", "柳丁", "柳橙", "橙", "奇異果", "檸檬", "apple"),
        .. Rules(Pantry, "fruit", 5, "香蕉", "酪梨", "牛油果", "banana"),
        .. Rules(Fridge, "fruit", 5, "油桃"),
        // Fresh meat.
        .. Rules(Fridge, "protein", 2, "豬肉", "牛肉", "雞肉", "羊肉", "鴨肉", "雞腿", "雞胸", "雞翅", "絞肉", "排骨",
            "五花", "里肌", "梅花", "牛排", "chicken", "pork", "beef"),
        .. Rules(Fridge, "protein", 2, "油雞"),
        // Any other chicken, duck or meat name, such as 鹽酥雞, 麻油雞, 薑母鴨 or 糖醋肉, may be a cooked dish and must not
        // fall to the salt, oil or sugar it is seasoned with.
        .. Rules(Fridge, "protein", 2, "雞", "鴨", "肉"),
        .. Rules(Pantry, "seasoning", 365, "肉桂", "雞粉"),
        .. Rules(Pantry, "other", 365, "雞精"),
        .. Rules(Fridge, "protein", 7, "培根", "火腿", "香腸", "熱狗", "bacon"),
        // Seafood.
        .. Rules(Fridge, "protein", 1, "蛤蜊", "蚵仔", "牡蠣", "蝦", "花枝", "透抽", "魷魚", "小卷", "螃蟹", "蟹"),
        .. Rules(Fridge, "protein", 2, "鮭魚", "鯛魚", "鱸魚", "虱目魚", "鯖魚", "魚", "fish", "salmon"),
        .. Rules(Fridge, "protein", 90, "蝦米", "蝦皮", "魚乾"),
        // Bread.
        .. Rules(Pantry, "staple", 3, "麵包", "饅頭", "包子", "bread"),
        .. Rules(Pantry, "staple", 4, "吐司", "toast"),
        .. Rules(Pantry, "staple", 2, "油條"),
        // Cakes, pastries and snacks.
        .. Rules(Fridge, "other", 3, "蛋糕", "蛋塔"),
        .. Rules(Fridge, "dairy", 5, "布丁"),
        .. Rules(Pantry, "other", 7, "蛋黃酥", "鳳梨酥", "太陽餅"),
        .. Rules(Pantry, "other", 60, "蛋捲", "蛋卷", "魚鬆", "肉鬆"),
        // Other cakes, pancakes, jellies, purées and sweet bean fillings are perishable, like 黑糖糕, 胡椒餅, 茶凍 or
        // 馬鈴薯泥, rather than the sugar, pepper, tea or potato they are made of.
        .. Rules(Fridge, "other", 3, "糕", "粿", "蘿蔔糕", "cake", "茶凍", "咖啡凍", "果凍", "仙草", "愛玉", "豆花", "泥",
            "豆沙", "蜜紅豆", "肉桂捲", "肉桂卷"),
        .. Rules(Fridge, "staple", 2, "餅"),
        .. Rules(Fridge, "other", 2, "湯", "soup"),
        .. Rules(Pantry, "other", 180, "餅乾", "蝦餅"),
        .. Rules(Pantry, "other", 365, "罐頭"),
        // Fresh rice and noodle foods.
        .. Rules(Fridge, "staple", 2, "涼麵"),
        .. Rules(Fridge, "staple", 3, "油飯", "米糕", "米苔目"),
        .. Rules(Fridge, "staple", 5, "油麵"),
        .. Rules(Fridge, "staple", FreshNoodleDays, "鮮麵", "生麵", "濕麵"),
        // Any other noodle name, such as the noodle soups 牛肉麵 or 陽春麵, may be a cooked or fresh perishable, so it
        // only gets a short fridge default; shelf-stable noodles are named by the dry-goods keywords below.
        .. Rules(Fridge, "staple", 2, "麵"),
        .. Rules(Fridge, "other", 3, "米漿"),
        .. Rules(Fridge, "other", 5, "米血"),
        .. Rules(Fridge, "other", 3, "米腸"),
        // Cooked rice keeps a few days in the fridge, never the dry rice's months in the pantry.
        .. Rules(Fridge, "staple", 3, "飯", "粽", "fried rice", "cooked rice", "steamed rice", "risotto"),
        .. Rules(Fridge, "staple", 2, "粥", "congee", "porridge"),
        .. Rules(Fridge, "staple", 1, "飯糰", "壽司", "便當", "rice ball", "onigiri", "sushi"),
        .. Rules(Fridge, "staple", 2, "noodle"),
        // Rice, noodles and dry goods.
        .. Rules(Pantry, "staple", 180, "白米", "糙米", "米", "壽司米", "sushi rice", "麵條", "麵線", "泡麵", "麵粉",
            "燕麥", "麵包粉", "蛋糕粉", "鬆餅粉", "rice", "instant noodle"),
        .. Rules(Pantry, "staple", 365, "義大利麵", "冬粉", "米粉", "rice noodle", "乾香菇", "紅豆", "綠豆",
            "pasta", "玉米粉", "太白粉", "地瓜粉", "樹薯粉", "糯米粉", "在來米粉"),
        // Sauces, oils and seasoning.
        .. Rules(Pantry, "seasoning", 365, "醬油", "沙拉油", "橄欖油", "麻油", "香油", "苦茶油", "油", "醋", "胡椒",
            "沙茶醬", "豆瓣醬", "米酒", "醬", "魚露", "薑黃"),
        .. Rules(Pantry, "seasoning", 180, "油蔥酥"),
        .. Rules(Pantry, "seasoning", 730, "鹽", "糖", "salt", "sugar"),
        .. Rules(Fridge, "seasoning", 7, "蒜泥"),
        .. Rules(Fridge, "seasoning", 30, "醬汁"),
        .. Rules(Fridge, "seasoning", 180, "味噌", "番茄醬", "美乃滋", "沙拉醬", "ketchup"),
        // Drinks, tea and coffee.
        .. Rules(Fridge, "other", 7, "果汁", "汁", "奶茶", "juice"),
        .. Rules(Pantry, "other", 180, "飲料", "汽水", "可樂", "啤酒", "咖啡", "茶", "coffee"),
        .. Rules(Pantry, "other", 365, "茶葉", "咖啡豆"),
    ];

    /// <summary>
    /// Returns the rule for the most specific keyword in the name, ignoring case. Chinese food names put the food
    /// itself last (高麗菜水餃 is a dumpling, 柳橙汁 a juice), so the keyword ending last wins, then the longest one
    /// (油菜 is a vegetable, not 油), then table order. Dietary labels such as 無糖 never match (see
    /// <see cref="DietaryLabels"/>). English keywords match whole words only (see <see cref="LastMatch"/>).
    /// A shelf-stable starch that is cooked (see <see cref="Prepared"/>) keeps only <see cref="PreparedDays"/> days in
    /// the fridge, and dry noodles labelled fresh, chilled (see <see cref="FreshLabels"/>) or frozen are fresh
    /// noodles keeping <see cref="FreshNoodleDays"/> days there, so frozen ones get the freezer's
    /// <see cref="FrozenDays"/> rather than the dry goods' year. A name saying 冷凍 (frozen) keeps its food's category and is stored
    /// in the freezer for at least <see cref="FrozenDays"/> days wherever 冷凍 appears, as in 冰淇淋（冷凍）, unless
    /// the 冷凍 is negated (see <see cref="SaysFrozen"/>); only a name matching no food rule gets the generic
    /// <see cref="FrozenFood"/> rule.
    /// </summary>
    public static InventoryPreset? Match(string name)
    {
        var food = WithoutDietaryLabels(name);
        var candidates = All
            .Where(rule => rule != FrozenFood)
            .Select(rule => (Rule: rule, At: LastMatch(food, rule.Keyword, rule.EndsWord)))
            .Where(candidate => candidate.At >= 0)
            .OrderByDescending(candidate => candidate.At + candidate.Rule.Keyword.Length)
            .ThenByDescending(candidate => candidate.Rule.Keyword.Length)
            .ToArray();
        var frozen = SaysFrozen(name);
        if (candidates.Length == 0)
            return frozen ? FrozenFood : null;

        var match = candidates[0].Rule;
        if (Prepared(food, candidates))
            match = match with { Location = Fridge, Days = PreparedDays };
        else if (DryNoodles.Contains(match.Keyword) && (frozen || FreshLabels.Any(label => LastMatch(food, label) >= 0)))
            match = match with { Location = Fridge, Days = FreshNoodleDays };
        return frozen ? match with { Location = Freezer, Days = Math.Max(match.Days, FrozenDays) } : match;
    }

    /// <summary>
    /// Whether the winning candidate is a <see cref="PreparedStarches"/> keyword that is part of a dish: the name holds
    /// a <see cref="CookedLabels"/> label, or another fridge or freezer food ends before the starch begins (蚵仔麵線,
    /// 牛肉米粉; the overlapping 玉米 in 玉米粉 does not count, and pantry foods such as 綠豆冬粉 are dry goods).
    /// </summary>
    private static bool Prepared(string food, (InventoryPreset Rule, int At)[] candidates)
    {
        var (starch, at) = candidates[0];
        return PreparedStarches.Contains(starch.Keyword) &&
            (CookedLabels.Any(label => LastMatch(food, label) >= 0) ||
             candidates.Any(other => other.Rule.Location != Pantry && other.At + other.Rule.Keyword.Length <= at));
    }

    /// <summary>
    /// Whether the name says 冷凍 (frozen) anywhere without one of the <see cref="FrozenNegations"/> right before it,
    /// so 雞胸肉（非冷凍） and 鮮奶（不可冷凍） stay fresh while 冷凍水餃 and 冰淇淋（冷凍） are frozen.
    /// </summary>
    internal static bool SaysFrozen(string name)
    {
        for (var at = name.IndexOf(Frozen, StringComparison.Ordinal); at >= 0;
             at = name.IndexOf(Frozen, at + Frozen.Length, StringComparison.Ordinal))
        {
            var before = name[..at];
            if (!FrozenNegations.Any(negation => before.EndsWith(negation, StringComparison.Ordinal)))
                return true;
        }
        return false;
    }

    /// <summary>
    /// Labels describing how much sugar, salt, oil or fat a food has. They name no food of their own, so 牛奶（無糖）
    /// is still milk, not the 糖 (sugar) that ends last.
    /// </summary>
    internal static readonly string[] DietaryLabels =
    [
        "無糖", "低糖", "微糖", "半糖", "少糖", "減糖", "零糖", "無加糖", "無鹽", "低鹽", "少鹽", "減鹽", "低鈉",
        "無油", "低油", "少油", "減油", "低脂", "脫脂", "無脂", "零脂", "全脂",
        "sugar-free", "sugar free", "no sugar", "low sugar", "salt-free", "salt free", "no salt", "low salt",
    ];

    /// <summary>
    /// The name with every <see cref="DietaryLabels"/> label, in any case, blanked out with spaces, so no keyword
    /// matches inside a label while every other character keeps its place.
    /// </summary>
    internal static string WithoutDietaryLabels(string name)
    {
        var chars = name.ToCharArray();
        foreach (var label in DietaryLabels)
            for (var at = name.IndexOf(label, StringComparison.OrdinalIgnoreCase); at >= 0;
                 at = name.IndexOf(label, at + label.Length, StringComparison.OrdinalIgnoreCase))
                Array.Fill(chars, ' ', at, label.Length);
        return new string(chars);
    }

    /// <summary>
    /// The start of the last case-insensitive occurrence of <paramref name="keyword"/> in <paramref name="name"/>, or -1.
    /// Where the keyword begins or ends with an ASCII letter, the name must not continue it with another ASCII letter
    /// (veggies holds no egg, licorice no rice), except for a plural s or es after it (eggs, cheeses). Chinese keywords
    /// match anywhere, since Chinese writes words without spaces, unless <paramref name="endsWord"/> requires that no
    /// other Chinese character follows them.
    /// </summary>
    internal static int LastMatch(string name, string keyword, bool endsWord = false)
    {
        var checkStart = char.IsAsciiLetter(keyword[0]);
        var checkEnd = char.IsAsciiLetter(keyword[^1]);
        for (var end = name.Length; end >= keyword.Length; end--)
        {
            var at = name.LastIndexOf(keyword, end - 1, end, StringComparison.OrdinalIgnoreCase);
            if (at < 0) return -1;
            if ((!checkStart || !LetterAt(name, at - 1)) && (!checkEnd || WordEndsAt(name, at + keyword.Length)) &&
                (!endsWord || !ChineseAt(name, at + keyword.Length)))
                return at;
            end = at + keyword.Length;
        }
        return -1;
    }

    private static bool WordEndsAt(string name, int index)
    {
        if (!LetterAt(name, index)) return true;
        var suffix = name.AsSpan(index);
        var plural = suffix.StartsWith("es", StringComparison.OrdinalIgnoreCase) ? 2
            : suffix.StartsWith("s", StringComparison.OrdinalIgnoreCase) ? 1 : 0;
        return plural > 0 && !LetterAt(name, index + plural);
    }

    private static bool ChineseAt(string name, int index) =>
        index < name.Length && char.GetUnicodeCategory(name[index]) == UnicodeCategory.OtherLetter;

    private static bool LetterAt(string name, int index) =>
        index >= 0 && index < name.Length && char.IsAsciiLetter(name[index]);

    private static IEnumerable<InventoryPreset> Rules(string location, string category, int days, params string[] keywords) =>
        keywords.Select(keyword => new InventoryPreset(keyword, location, category, days));
}
