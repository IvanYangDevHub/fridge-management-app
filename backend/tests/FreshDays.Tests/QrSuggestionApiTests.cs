using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using Xunit;
using static FreshDays.Tests.InventoryRecognitionApiTests;
using static FreshDays.Tests.RecognitionTestKit;

namespace FreshDays.Tests;

public class QrSuggestionApiTests
{
    [Fact]
    public async Task QrItemsGetSuggestionsWithoutGeminiOrTheQuota()
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        await InventorySuggestionApiTests.Seed(kit.Harness, household, "old-banana", "香蕉",
            """{"location": "fridge", "category": "fruit", "createdAt": "2026-12-01T02:00:00.000Z"}""", "\"2026-12-05\"");
        var longName = new string('奶', 101);

        using var response = await Json(browser, Path(household, "/recognition/qr"), JsonSerializer.Serialize(new
        {
            items = new object[]
            {
                new { name = " 鮮奶 ", quantity = 1, unit = "瓶" },
                new { name = "香蕉", quantity = 2.5, unit = " 份 ", location = "freezer" },
                new { name = "神秘食物", quantity = 1, unit = "包" },
                new { name = longName, quantity = 1, unit = "瓶" },
            },
        }), "application/json; charset=utf-8");

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        var body = await Body(response);
        Assert.Equal(["source", "date", "items", "warnings", "quota"], body.EnumerateObject().Select(property => property.Name));
        Assert.Equal("qr", body.GetProperty("source").GetString());
        Assert.Equal("2026-12-21", body.GetProperty("date").GetString());
        var items = body.GetProperty("items").EnumerateArray().ToArray();
        AssertItem(items[0], "鮮奶", 1, "瓶", false, "fridge", "suggested", "dairy", "2026-12-28", "preset");
        // History wins, and a QR item has no spoken location.
        AssertItem(items[1], "香蕉", 2.5, "份", false, "fridge", "suggested", "fruit", "2026-12-25", "history");
        AssertItem(items[2], "神秘食物", 1, "包", false, "fridge", "suggested", "other", null, "none");
        AssertItem(items[3], longName, 1, "瓶", false, "fridge", "suggested", "other", null, "none");
        Assert.Equal(["name_too_long"], body.GetProperty("warnings").EnumerateArray().Select(warning => warning.GetString()));
        AssertQuota(body.GetProperty("quota"), 0, "2026-12-22T00:00:00+08:00");
        Assert.Empty(kit.Gemini.Requests);
        Assert.Equal(1L, await kit.Harness.Scalar<long>("SELECT count(*) FROM inventory_items"));
    }

    [Fact]
    public async Task FiftyItemsFitInOneRequest()
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        var names = Enumerable.Range(0, 50).Select(index => $"鮮奶{index}").ToArray();

        using var response = await Qr(browser, household, new { items = names.Select(name => new { name, quantity = 1, unit = "瓶" }) });

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal(names, (await Body(response)).GetProperty("items").EnumerateArray()
            .Select(item => item.GetProperty("name").GetString()));
    }

    [Theory]
    [InlineData("{")]
    [InlineData("[]")]
    [InlineData("{}")]
    [InlineData("""{"items": {}}""")]
    [InlineData("""{"items": []}""")]
    [InlineData("TOO_MANY")]
    public async Task MalformedRequestsAreInvalid(string json)
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        if (json == "TOO_MANY")
            json = JsonSerializer.Serialize(new { items = Enumerable.Repeat(new { name = "蛋", quantity = 1, unit = "盒" }, 51) });

        using var response = await Json(browser, Path(household, "/recognition/qr"), json);

        await AssertError(response, HttpStatusCode.BadRequest, "invalid_request");
    }

    [Theory]
    [InlineData("""1""")]
    [InlineData("""{"quantity": 1, "unit": "盒"}""")]
    [InlineData("""{"name": "  ", "quantity": 1, "unit": "盒"}""")]
    [InlineData("""{"name": 5, "quantity": 1, "unit": "盒"}""")]
    [InlineData("""{"name": "蛋\u0000", "quantity": 1, "unit": "盒"}""")]
    [InlineData("""{"name": "\ud800", "quantity": 1, "unit": "盒"}""")]
    [InlineData("""{"name": "LONGEST", "quantity": 1, "unit": "盒"}""")]
    [InlineData("""{"name": "蛋", "unit": "盒"}""")]
    [InlineData("""{"name": "蛋", "quantity": 0, "unit": "盒"}""")]
    [InlineData("""{"name": "蛋", "quantity": -2, "unit": "盒"}""")]
    [InlineData("""{"name": "蛋", "quantity": "1", "unit": "盒"}""")]
    [InlineData("""{"name": "蛋", "quantity": 1e400, "unit": "盒"}""")]
    [InlineData("""{"name": "蛋", "quantity": 1}""")]
    [InlineData("""{"name": "蛋", "quantity": 1, "unit": " "}""")]
    public async Task UnusableItemsAreUnreadable(string item)
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        item = item.Replace("LONGEST", new string('蛋', 501));

        using var response = await Json(browser, Path(household, "/recognition/qr"),
            $$"""{"items": [{"name": "鮮奶", "quantity": 1, "unit": "瓶"}, {{item}}]}""");

        await AssertError(response, HttpStatusCode.UnprocessableEntity, "qr_unreadable");
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RequestsOverSixtyFourKibibytesAreTooLarge(bool streamed)
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();
        var json = JsonSerializer.Serialize(new { items = new[] { new { name = "蛋", quantity = 1, unit = new string('盒', 30_000) } } });
        var bytes = Encoding.UTF8.GetBytes(json);
        Assert.True(bytes.Length > 64 * 1024);
        using var response = await Send(browser, Path(household, "/recognition/qr"), bytes, "application/json", streamed);

        await AssertError(response, HttpStatusCode.RequestEntityTooLarge, "payload_too_large");
    }

    [Theory]
    [InlineData("text/plain")]
    [InlineData("application/x-www-form-urlencoded")]
    public async Task OnlyJsonIsAccepted(string contentType)
    {
        await using var kit = await Create();
        var (browser, household) = await kit.Owner();

        using var response = await Json(browser, Path(household, "/recognition/qr"),
            """{"items": [{"name": "蛋", "quantity": 1, "unit": "盒"}]}""", contentType);

        await AssertError(response, HttpStatusCode.UnsupportedMediaType, "unsupported_media_type");
    }
}
