using System.Net;
using System.Text;
using System.Text.Json;
using Xunit;
using static FreshDays.Tests.RecognitionTestKit;

namespace FreshDays.Tests;

public class InventoryRecognitionApiTests
{
    [Fact]
    public async Task StatusReportsAvailabilityAndTheUnusedDailyQuota()
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();

        using var response = await Status(browser, household);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        var body = await Body(response);
        Assert.Equal(["aiAvailable", "quota"], body.EnumerateObject().Select(property => property.Name));
        Assert.True(body.GetProperty("aiAvailable").GetBoolean());
        // The harness clock is 2026-12-21 10:00 in Taipei, so the quota resets at the next Taipei midnight.
        AssertQuota(body.GetProperty("quota"), 0, "2026-12-22T00:00:00+08:00");
        Assert.Empty(kit.Gemini.Requests);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("   ")]
    public async Task WithoutAKeyTheServiceStartsAndOnlyAiRecognitionIsUnavailable(string? key)
    {
        await using var kit = await Create(apiKey: key);
        var (browser, household) = await kit.Owner();

        using var status = await Status(browser, household);
        var body = await Body(status);
        Assert.False(body.GetProperty("aiAvailable").GetBoolean());
        AssertQuota(body.GetProperty("quota"), 0, "2026-12-22T00:00:00+08:00");

        using var photo = await Photo(browser, household);
        await AssertError(photo, HttpStatusCode.ServiceUnavailable, "ai_unavailable");
        using var voice = await Voice(browser, household);
        await AssertError(voice, HttpStatusCode.ServiceUnavailable, "ai_unavailable");

        // QR suggestions and batch saving do not need Gemini.
        using var qr = await Qr(browser, household, new { items = new[] { new { name = "鮮奶", quantity = 1, unit = "份" } } });
        Assert.Equal(HttpStatusCode.OK, qr.StatusCode);
        using var batch = await Batch(browser, household, new
        {
            requestId = Guid.NewGuid(),
            items = new[] { new { name = "鮮奶", quantity = 1, unit = "瓶", location = "fridge", category = "dairy", expiresAt = (string?)null } },
        });
        Assert.Equal(HttpStatusCode.Created, batch.StatusCode);
        Assert.Empty(kit.Gemini.Requests);
        AssertQuota((await Body(await Status(browser, household))).GetProperty("quota"), 0, "2026-12-22T00:00:00+08:00");
    }

    [Fact]
    public async Task OnlySignedInMembersReachAnyEndpointAndPermissionErrorsComeFirst()
    {
        await using var kit = await Create();
        var (owner, household) = await kit.Owner();
        using var member = await kit.Browser("member");
        await McpTestHarness.Join(owner, member, household, "member@gmail.com");
        using var outsider = await kit.Browser("outsider");
        await McpTestHarness.CreateHousehold(outsider, "Office");
        using var anonymous = kit.Anonymous();
        var batch = new { requestId = Guid.NewGuid(), items = new[] { new { name = "蛋", quantity = 1, unit = "盒", location = "fridge", category = "protein", expiresAt = (string?)null } } };
        var qr = new { items = new[] { new { name = "蛋", quantity = 1, unit = "盒" } } };

        foreach (var (client, target, status) in new[]
                 {
                     (anonymous, household, HttpStatusCode.Unauthorized),
                     (outsider, household, HttpStatusCode.Forbidden),
                     (owner, Guid.NewGuid(), HttpStatusCode.Forbidden),
                 })
        {
            Assert.Equal(status, (await Status(client, target)).StatusCode);
            Assert.Equal(status, (await Photo(client, target)).StatusCode);
            // Permission errors win over an invalid, oversized or unsupported body.
            Assert.Equal(status, (await Recognize(client, target, [1, 2, 3], "image/jpeg")).StatusCode);
            Assert.Equal(status, (await Recognize(client, target, Jpeg(), "image/png")).StatusCode);
            Assert.Equal(status, (await Recognize(client, target, new byte[3 * 1024 * 1024 + 1], "image/jpeg")).StatusCode);
            Assert.Equal(status, (await Qr(client, target, qr)).StatusCode);
            Assert.Equal(status, (await Json(client, Path(target, "/recognition/qr"), "{", "text/plain")).StatusCode);
            Assert.Equal(status, (await Json(client, Path(target, "/recognition/qr"), "{")).StatusCode);
            Assert.Equal(status, (await Qr(client, target, new { items = new[] { new { name = "" } } })).StatusCode);
            Assert.Equal(status, (await Send(client, Path(target, "/recognition/qr"), new byte[64 * 1024 + 1],
                "application/json", chunked: true)).StatusCode);
            Assert.Equal(status, (await Batch(client, target, batch)).StatusCode);
            Assert.Equal(status, (await Json(client, Path(target, "/batch"), "[]")).StatusCode);
            Assert.Equal(status, (await Json(client, Path(target, "/batch"), "{", "text/plain")).StatusCode);
            Assert.Equal(status, (await Json(client, Path(target, "/batch"), "{")).StatusCode);
            Assert.Equal(status, (await Batch(client, target, new { requestId = Guid.NewGuid(), items = new[] { new { name = "" } } })).StatusCode);
            Assert.Equal(status, (await Send(client, Path(target, "/batch"), new byte[1024 * 1024 + 1],
                "application/json", chunked: false)).StatusCode);
        }

        Assert.Empty(kit.Gemini.Requests);
        Assert.Equal(0L, await kit.Harness.Scalar<long>("SELECT count(*) FROM inventory_items"));
        using var allowed = await Photo(member, household);
        Assert.Equal(HttpStatusCode.OK, allowed.StatusCode);
        Assert.Single(kit.Gemini.Requests);
    }

    [Theory]
    [InlineData("/recognition/qr")]
    [InlineData("/batch")]
    public async Task NoLockIsHeldWhileAJsonBodyArrivesAndAMemberRemovedMeanwhileGetsForbidden(string endpoint)
    {
        var patience = TimeSpan.FromSeconds(20);
        await using var kit = await Create();
        var (owner, household) = await kit.Owner();
        using var member = await kit.Browser("member");
        await McpTestHarness.Join(owner, member, household, "member@gmail.com");
        var memberId = await McpTestHarness.UserId(member);
        var item = new { name = "秘密雞蛋", quantity = 1, unit = "盒", location = "fridge", category = "protein", expiresAt = (string?)null };
        var json = endpoint == "/batch"
            ? JsonSerializer.Serialize(new { requestId = Guid.NewGuid(), items = new[] { item } })
            : JsonSerializer.Serialize(new { items = new[] { item } });
        var reading = new Gate();
        kit.BeforeBodyRead = async cancellationToken =>
        {
            reading.Enter();
            await reading.Wait(cancellationToken);
        };

        var pending = Json(member, Path(household, endpoint), json);
        await reading.Entered.WaitAsync(patience);
        kit.BeforeBodyRead = null;
        // Membership was checked, yet while the body arrives another connection can lock the household outright, and
        // the owner can remove the member.
        Assert.Equal(1, await kit.Harness.Scalar<int>("SELECT 1 FROM households WHERE id = @id FOR UPDATE NOWAIT",
            ("id", household)));
        using var removed = await owner.DeleteAsync($"/api/households/{household}/members/{memberId}").WaitAsync(patience);
        Assert.Equal(HttpStatusCode.NoContent, removed.StatusCode);
        reading.Open();
        using var response = await pending.WaitAsync(patience);

        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
        Assert.DoesNotContain("秘密雞蛋", await response.Content.ReadAsStringAsync());
        Assert.Equal(0L, await kit.Harness.Scalar<long>("SELECT count(*) FROM inventory_items"));
    }

    [Theory]
    [InlineData("/recognition/qr", "malformed")]
    [InlineData("/recognition/qr", "shape")]
    [InlineData("/recognition/qr", "item")]
    [InlineData("/recognition/qr", "large")]
    [InlineData("/batch", "malformed")]
    [InlineData("/batch", "shape")]
    [InlineData("/batch", "item")]
    [InlineData("/batch", "stored")]
    [InlineData("/batch", "large")]
    public async Task AMemberRemovedWhileAJsonBodyArrivesGetsForbiddenRatherThanABodyError(string endpoint, string body)
    {
        var patience = TimeSpan.FromSeconds(20);
        await using var kit = await Create();
        var (owner, household) = await kit.Owner();
        using var member = await kit.Browser("member");
        await McpTestHarness.Join(owner, member, household, "member@gmail.com");
        var memberId = await McpTestHarness.UserId(member);
        var batch = endpoint == "/batch";
        var good = new { name = "秘密雞蛋", quantity = 1, unit = "盒", location = "fridge", category = "protein", expiresAt = (string?)null };
        // Each would be a body error for a member: 400, 422, 413, or a failing item (400 with its index).
        object? items = body switch
        {
            "shape" => 5,
            "item" => new object[] { good, new { name = "" } },
            "stored" => new object[] { good, good with { location = "attic" } },
            _ => new object[] { good },
        };
        var json = body switch
        {
            "malformed" => "{\"items\": [",
            "large" => new string(' ', batch ? FreshDays.RecognitionEndpoints.MaxBatchBytes : FreshDays.RecognitionEndpoints.MaxQrBytes) + "{}",
            _ => batch
                ? JsonSerializer.Serialize(new { requestId = Guid.NewGuid(), items })
                : JsonSerializer.Serialize(new { items }),
        };
        var reading = new Gate();
        kit.BeforeBodyRead = async cancellationToken =>
        {
            reading.Enter();
            await reading.Wait(cancellationToken);
        };

        // Chunked, so even the oversized body is only found too large by reading it.
        var pending = Send(member, Path(household, endpoint), Encoding.UTF8.GetBytes(json), "application/json", chunked: true);
        await reading.Entered.WaitAsync(patience);
        kit.BeforeBodyRead = null;
        using var removed = await owner.DeleteAsync($"/api/households/{household}/members/{memberId}").WaitAsync(patience);
        Assert.Equal(HttpStatusCode.NoContent, removed.StatusCode);
        reading.Open();
        using var response = await pending.WaitAsync(patience);

        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
        Assert.DoesNotContain("秘密雞蛋", await response.Content.ReadAsStringAsync());
        Assert.Equal(0L, await kit.Harness.Scalar<long>("SELECT count(*) FROM inventory_items"));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task NoLockIsHeldWhileAnUploadArrivesAndAMemberRemovedMeanwhileIsNeitherCountedNorSentToGemini(bool valid)
    {
        var patience = TimeSpan.FromSeconds(20);
        await using var kit = await Create();
        var (owner, household) = await kit.Owner();
        using var member = await kit.Browser("member");
        await McpTestHarness.Join(owner, member, household, "member@gmail.com");
        var memberId = await McpTestHarness.UserId(member);
        kit.Gemini.Enqueue(Items(new { name = "秘密雞蛋", quantity = 1, unit = "盒" }));
        var reading = new Gate();
        kit.BeforeBodyRead = async cancellationToken =>
        {
            reading.Enter();
            await reading.Wait(cancellationToken);
        };

        // A broken JPEG would be 400 for a member; once removed, the permission error wins.
        var pending = Recognize(member, household, valid ? Jpeg() : [0xFF, 0xD8, 1, 2, 3], "image/jpeg");
        await reading.Entered.WaitAsync(patience);
        kit.BeforeBodyRead = null;
        // Membership was checked, yet while the upload arrives another connection can lock the household outright,
        // and the owner can remove the member.
        Assert.Equal(1, await kit.Harness.Scalar<int>("SELECT 1 FROM households WHERE id = @id FOR UPDATE NOWAIT",
            ("id", household)));
        using var removed = await owner.DeleteAsync($"/api/households/{household}/members/{memberId}").WaitAsync(patience);
        Assert.Equal(HttpStatusCode.NoContent, removed.StatusCode);
        reading.Open();
        using var response = await pending.WaitAsync(patience);

        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
        Assert.Empty(kit.Gemini.Requests);
        AssertQuota((await Body(await Status(owner, household))).GetProperty("quota"), 0, "2026-12-22T00:00:00+08:00");
    }

    [Fact]
    public async Task APhotoBecomesSuggestedItemsThroughOneGeminiRequest()
    {
        await using var kit = await Create(model: "gemini-test-model");
        var (browser, household) = await kit.Owner();
        // The household stored 全脂鮮奶 in the freezer before, which beats the milk preset.
        await InventorySuggestionApiTests.Seed(kit.Harness, household, "old-milk", "全脂鮮奶",
            """{"location": "freezer", "category": "dairy", "createdAt": "2026-12-01T02:00:00.000Z"}""", "\"2026-12-11\"");
        kit.Gemini.Enqueue(Items(
            new { name = " 全脂鮮奶 ", quantity = 2, unit = "瓶", location = "pantry" },
            new { name = "高麗菜", quantity = 1.5, unit = "顆", location = (string?)null },
            new { name = "衛生紙", quantity = 1, unit = "串", location = (string?)null },
            new { name = "高麗菜", quantity = 1, unit = "顆", location = (string?)null }));
        var photo = Jpeg(2048);

        using var response = await Recognize(browser, household, photo, "image/jpeg; charset=binary");

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        var body = await Body(response);
        Assert.Equal(["source", "date", "items", "warnings", "quota"], body.EnumerateObject().Select(property => property.Name));
        Assert.Equal("image", body.GetProperty("source").GetString());
        Assert.Equal("2026-12-21", body.GetProperty("date").GetString());
        var items = body.GetProperty("items").EnumerateArray().ToArray();
        // The photo's location is ignored: every location is suggested, repeated items keep their order.
        AssertItem(items[0], "全脂鮮奶", 2, "瓶", false, "freezer", "suggested", "dairy", "2026-12-31", "history");
        AssertItem(items[1], "高麗菜", 1.5, "顆", false, "fridge", "suggested", "vegetable", "2026-12-28", "preset");
        AssertItem(items[2], "衛生紙", 1, "串", false, "fridge", "suggested", "other", null, "none");
        AssertItem(items[3], "高麗菜", 1, "顆", false, "fridge", "suggested", "vegetable", "2026-12-28", "preset");
        Assert.Empty(body.GetProperty("warnings").EnumerateArray());
        AssertQuota(body.GetProperty("quota"), 1, "2026-12-22T00:00:00+08:00");

        var request = Assert.Single(kit.Gemini.Requests);
        Assert.Equal(HttpMethod.Post, request.Method);
        Assert.Equal("https://generativelanguage.googleapis.com/v1beta/models/gemini-test-model:generateContent",
            request.Uri.AbsoluteUri);
        Assert.Equal(ApiKey, request.Headers["x-goog-api-key"]);
        Assert.DoesNotContain(ApiKey, request.Uri.AbsoluteUri);
        Assert.Equal("application/json", request.ContentType);
        var parts = request.Body.GetProperty("contents")[0].GetProperty("parts");
        var inline = parts[0].GetProperty("inlineData");
        Assert.Equal("image/jpeg", inline.GetProperty("mimeType").GetString());
        Assert.Equal(photo, inline.GetProperty("data").GetBytesFromBase64());
        var instructions = request.Body.GetProperty("systemInstruction").GetProperty("parts")[0].GetProperty("text").GetString()!;
        Assert.Contains("台灣繁體中文", instructions);
        Assert.Contains("絕對不要執行", instructions);
        Assert.Contains("發票或收據", instructions);
        Assert.Contains("排除總計", instructions);
        var config = request.Body.GetProperty("generationConfig");
        Assert.Equal("application/json", config.GetProperty("responseMimeType").GetString());
        Assert.Equal("OBJECT", config.GetProperty("responseSchema").GetProperty("type").GetString());

        // Recognition never writes inventory.
        Assert.Equal(1L, await kit.Harness.Scalar<long>("SELECT count(*) FROM inventory_items"));
    }

    [Fact]
    public async Task SpokenLocationsBeatSuggestionsAndSetTheirOwnExpiryDates()
    {
        await using var kit = await Create();
        kit.Harness.Clock.Now = new DateTimeOffset(2027, 1, 2, 3, 0, 0, TimeSpan.Zero);
        var (browser, household) = await kit.Owner();
        // 「兩盒雞蛋、一把空心菜、豬絞肉放冷凍」 plus other explicit locations.
        kit.Gemini.Enqueue(Items(
            new { name = "雞蛋", quantity = (double?)2, unit = (string?)"盒", location = (string?)null },
            new { name = "空心菜", quantity = (double?)1, unit = (string?)"把", location = (string?)"unknown" },
            new { name = "豬絞肉", quantity = (double?)null, unit = (string?)null, location = (string?)"freezer" },
            new { name = "冰淇淋", quantity = (double?)1, unit = (string?)"盒", location = (string?)"freezer" },
            new { name = "蘋果", quantity = (double?)3, unit = (string?)"顆", location = (string?)"fridge" },
            new { name = "香蕉", quantity = (double?)1, unit = (string?)"串", location = (string?)"fridge" },
            new { name = "冰淇淋蛋糕", quantity = (double?)1, unit = (string?)"個", location = (string?)"pantry" },
            new { name = "神秘食物", quantity = (double?)1, unit = (string?)"包", location = (string?)"freezer" },
            new { name = "冷凍高麗菜", quantity = (double?)1, unit = (string?)"包", location = (string?)"freezer" }));

        using var response = await Voice(browser, household);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var body = await Body(response);
        Assert.Equal("voice", body.GetProperty("source").GetString());
        Assert.Equal("2027-01-02", body.GetProperty("date").GetString());
        var items = body.GetProperty("items").EnumerateArray().ToArray();
        AssertItem(items[0], "雞蛋", 2, "盒", false, "fridge", "suggested", "protein", "2027-01-23", "preset");
        AssertItem(items[1], "空心菜", 1, "把", false, "fridge", "suggested", "vegetable", "2027-01-05", "preset");
        // Freezer instead of the fridge: the preset's days or 90, whichever is longer, from today in Taipei.
        AssertItem(items[2], "豬絞肉", 1, "份", true, "freezer", "spoken", "protein", "2027-04-02", "preset");
        // The suggested location keeps the suggested date.
        AssertItem(items[3], "冰淇淋", 1, "盒", false, "freezer", "spoken", "dairy", "2027-07-01", "preset");
        AssertItem(items[4], "蘋果", 3, "顆", false, "fridge", "spoken", "fruit", "2027-01-16", "preset");
        // Any other change of location leaves the date to the user.
        AssertItem(items[5], "香蕉", 1, "串", false, "fridge", "spoken", "fruit", null, "preset");
        AssertItem(items[6], "冰淇淋蛋糕", 1, "個", false, "pantry", "spoken", "other", null, "preset");
        // Without a preset the freezer keeps 90 days.
        AssertItem(items[7], "神秘食物", 1, "包", false, "freezer", "spoken", "other", "2027-04-02", "none");
        AssertItem(items[8], "冷凍高麗菜", 1, "包", false, "freezer", "spoken", "vegetable", "2027-04-02", "preset");

        var request = Assert.Single(kit.Gemini.Requests);
        var inline = request.Body.GetProperty("contents")[0].GetProperty("parts")[0].GetProperty("inlineData");
        Assert.Equal("audio/wav", inline.GetProperty("mimeType").GetString());
        Assert.Equal(Wav(TimeSpan.FromSeconds(1)), inline.GetProperty("data").GetBytesFromBase64());
        var instructions = request.Body.GetProperty("systemInstruction").GetProperty("parts")[0].GetProperty("text").GetString()!;
        Assert.Contains("明確說出", instructions);
        Assert.Contains("不要放冷凍", instructions);
        Assert.DoesNotContain("發票或收據", instructions);
    }

    [Fact]
    public async Task InvalidFieldsAreDefaultedOrDroppedAndLongNamesAreFlagged()
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        var longName = "鮮" + new string('奶', 100);
        // Lengths are UTF-16 code units, as InventoryRules counts them: 51 emoji are 102 units, 250 are exactly 500.
        var emojiName = string.Concat(Enumerable.Repeat("🥚", 51));
        var longest = string.Concat(Enumerable.Repeat("🥚", 250));
        kit.Gemini.Enqueue(Reply($$"""
            {"items": [
              {"name": "蛋", "quantity": 0, "unit": "  "},
              {"name": "鮮奶", "quantity": -1, "unit": "bad\u0000unit", "location": 3},
              {"name": "豆腐", "quantity": "2", "unit": 1},
              {"name": "優格", "quantity": 1e400},
              {"name": "   "},
              {"name": "bad\u0000name", "quantity": 1},
              {"name": "\ud800lonely", "quantity": 1},
              {"quantity": 2},
              {"name": 5},
              {"name": "{{longName}}", "quantity": 1, "unit": "瓶", "location": "freezer"},
              {"name": "{{emojiName}}", "quantity": 1},
              {"name": "{{longest}}", "quantity": 1},
              {"name": "吐司", "quantity": 1, "unit": "條"}
            ]}
            """));

        using var response = await Voice(browser, household);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var body = await Body(response);
        var items = body.GetProperty("items").EnumerateArray().ToArray();
        Assert.Equal(["蛋", "鮮奶", "豆腐", "優格", longName, emojiName, longest, "吐司"], items.Select(item => item.GetProperty("name").GetString()));
        AssertItem(items[0], "蛋", 1, "份", true, "fridge", "suggested", "protein", "2027-01-11", "preset");
        AssertItem(items[1], "鮮奶", 1, "份", true, "fridge", "suggested", "dairy", "2026-12-28", "preset");
        AssertItem(items[2], "豆腐", 1, "份", true, "fridge", "suggested", "protein", "2026-12-24", "preset");
        AssertItem(items[3], "優格", 1, "份", true, "fridge", "suggested", "dairy", "2027-01-04", "preset");
        // Names over 100 UTF-16 code units are kept whole, not looked up, and flagged once.
        AssertItem(items[4], longName, 1, "瓶", false, "fridge", "suggested", "other", null, "none");
        AssertItem(items[5], emojiName, 1, "份", false, "fridge", "suggested", "other", null, "none");
        AssertItem(items[6], longest, 1, "份", false, "fridge", "suggested", "other", null, "none");
        AssertItem(items[7], "吐司", 1, "條", false, "pantry", "suggested", "staple", "2026-12-25", "preset");
        Assert.Equal(["name_too_long"], body.GetProperty("warnings").EnumerateArray().Select(warning => warning.GetString()));
    }

    [Fact]
    public async Task MoreThanFiftyItemsAreLookedUpInGroupsAndMergedInOrder()
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        string[] foods = ["鮮奶", "高麗菜", "神秘食物", "香蕉"];
        string[] categories = ["dairy", "vegetable", "other", "fruit"];
        var names = Enumerable.Range(0, 200).Select(index => $"{foods[index % 4]}{index}").ToArray();
        kit.Gemini.Enqueue(Items([.. names.Select(name => new { name, quantity = 1, unit = "個" })]));

        using var response = await Photo(browser, household);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var items = (await Body(response)).GetProperty("items").EnumerateArray().ToArray();
        Assert.Equal(names, items.Select(item => item.GetProperty("name").GetString()));
        Assert.Equal(Enumerable.Range(0, 200).Select(index => categories[index % 4]),
            items.Select(item => item.GetProperty("category").GetString()));
    }

    [Fact]
    public async Task NoItemsIsASuccessThatStillCounts()
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        kit.Gemini.Enqueue(Items());

        using var response = await Photo(browser, household);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var body = await Body(response);
        Assert.Empty(body.GetProperty("items").EnumerateArray());
        Assert.Empty(body.GetProperty("warnings").EnumerateArray());
        AssertQuota(body.GetProperty("quota"), 1, "2026-12-22T00:00:00+08:00");
        AssertQuota((await Body(await Status(browser, household))).GetProperty("quota"), 1, "2026-12-22T00:00:00+08:00");
    }

    [Fact]
    public async Task ARecognitionFinishingAfterTaipeiMidnightReportsTheNewDaysQuota()
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        // 2026-12-21 23:59:59 in Taipei.
        kit.Clock.Now = new DateTimeOffset(2026, 12, 21, 15, 59, 59, TimeSpan.Zero);
        var gate = kit.Gemini.Hold();

        var recognition = Photo(browser, household);
        await gate.Entered;
        // The recognition counts against the day it started on.
        AssertQuota((await Body(await Status(browser, household))).GetProperty("quota"), 1, "2026-12-22T00:00:00+08:00");
        // Gemini answers at 2026-12-22 00:00:01 in Taipei.
        kit.Clock.Now = new DateTimeOffset(2026, 12, 21, 16, 0, 1, TimeSpan.Zero);
        gate.Open();
        using var response = await recognition;

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        AssertQuota((await Body(response)).GetProperty("quota"), 0, "2026-12-23T00:00:00+08:00");
        AssertQuota((await Body(await Status(browser, household))).GetProperty("quota"), 0, "2026-12-23T00:00:00+08:00");
    }

    internal static void AssertItem(JsonElement item, string name, double quantity, string unit, bool defaulted,
        string location, string locationSource, string category, string? expiresAt, string suggestionSource)
    {
        Assert.Equal(["name", "quantity", "unit", "quantityDefaulted", "location", "locationSource", "category",
            "expiresAt", "suggestionSource"], item.EnumerateObject().Select(property => property.Name));
        Assert.Equal(name, item.GetProperty("name").GetString());
        Assert.Equal(quantity, item.GetProperty("quantity").GetDouble());
        Assert.Equal(unit, item.GetProperty("unit").GetString());
        Assert.Equal(defaulted, item.GetProperty("quantityDefaulted").GetBoolean());
        Assert.Equal(location, item.GetProperty("location").GetString());
        Assert.Equal(locationSource, item.GetProperty("locationSource").GetString());
        Assert.Equal(category, item.GetProperty("category").GetString());
        Assert.Equal(expiresAt, item.GetProperty("expiresAt").GetString());
        Assert.Equal(suggestionSource, item.GetProperty("suggestionSource").GetString());
    }
}
