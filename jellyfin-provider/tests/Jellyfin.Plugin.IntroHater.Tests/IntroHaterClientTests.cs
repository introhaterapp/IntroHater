using System.Net;
using System.Text;
using Jellyfin.Plugin.IntroHater.Api;
using Xunit;

namespace Jellyfin.Plugin.IntroHater.Tests;

/// <summary>
/// Stub <see cref="HttpMessageHandler"/> that records requests and returns a
/// canned response — no network involved.
/// </summary>
internal sealed class StubHandler : HttpMessageHandler
{
    private readonly Func<HttpRequestMessage, HttpResponseMessage> _responder;

    public StubHandler(Func<HttpRequestMessage, HttpResponseMessage> responder)
    {
        _responder = responder;
    }

    public List<HttpRequestMessage> Requests { get; } = new();

    public List<string?> ApiKeys { get; } = new();

    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        Requests.Add(request);
        ApiKeys.Add(request.Headers.TryGetValues(IntroHaterClient.ApiKeyHeader, out var values)
            ? string.Join(",", values)
            : null);
        return Task.FromResult(_responder(request));
    }
}

internal static class Stub
{
    public static HttpResponseMessage Json(string json, HttpStatusCode status = HttpStatusCode.OK)
        => new(status) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    public static IntroHaterClient Client(StubHandler handler, string apiKey = "test-key")
        => new(new HttpClient(handler), "https://introhater.example/", apiKey);
}

public class IntroHaterClientTests
{
    // Shape copied from the server's swagger example for
    // GET /api/v1/segments/{videoId} (bare array).
    private const string PerItemJson = """
        [
          { "videoId": "tt0903747:1:1", "start": 0, "end": 92.5, "label": "Intro", "votes": 3, "verified": false },
          { "videoId": "tt0903747:1:1", "start": 2500, "end": 2580, "label": "Credits", "source": "theintrodb" }
        ]
        """;

    [Fact]
    public async Task GetSegments_ParsesBareArrayAndSendsApiKeyHeader()
    {
        var handler = new StubHandler(_ => Stub.Json(PerItemJson));
        var client = Stub.Client(handler);

        var segments = await client.GetSegmentsAsync("tt0903747:1:1");

        Assert.Equal(2, segments.Count);
        Assert.Equal("tt0903747:1:1", segments[0].VideoId);
        Assert.Equal(0, segments[0].Start);
        Assert.Equal(92.5, segments[0].End);
        Assert.Equal("Intro", segments[0].Label);
        Assert.Equal(3, segments[0].Votes);
        Assert.Equal("theintrodb", segments[1].Source);

        var request = Assert.Single(handler.Requests);
        Assert.Equal("test-key", Assert.Single(handler.ApiKeys));
        // The colon-bearing video id must be URL-escaped in the path.
        Assert.Equal("/api/v1/segments/tt0903747%3A1%3A1", request.RequestUri!.AbsolutePath);
    }

    [Fact]
    public async Task GetSegments_EmptyArray_ReturnsEmpty()
    {
        var handler = new StubHandler(_ => Stub.Json("[]"));
        var segments = await Stub.Client(handler).GetSegmentsAsync("tt0000000:1:1");
        Assert.Empty(segments);
    }

    [Fact]
    public async Task GetSegments_ErrorStatus_ThrowsHttpRequestException()
    {
        var handler = new StubHandler(_ => Stub.Json("""{ "error": "Invalid or expired API key" }""", HttpStatusCode.Unauthorized));
        await Assert.ThrowsAsync<HttpRequestException>(
            () => Stub.Client(handler).GetSegmentsAsync("tt0903747:1:1"));
    }

    [Fact]
    public async Task GetSegments_MalformedJson_Throws()
    {
        var handler = new StubHandler(_ => Stub.Json("this is not json"));
        await Assert.ThrowsAnyAsync<Exception>(
            () => Stub.Client(handler).GetSegmentsAsync("tt0903747:1:1"));
    }

    // Shape from the export endpoint in src/routes/v1.js.
    private const string ExportPage1 = """
        {
          "generatedAt": "2026-12-15T00:00:00.000Z",
          "total": 3,
          "count": 2,
          "nextCursor": 2,
          "segments": [
            { "videoId": "tt0903747:1:1", "start": 0, "end": 90, "label": "Intro" },
            { "videoId": "tt0903747:1:2", "start": 5, "end": 95, "label": "Intro" }
          ]
        }
        """;

    private const string ExportPage2 = """
        {
          "generatedAt": "2026-12-15T00:00:00.000Z",
          "total": 3,
          "count": 1,
          "nextCursor": null,
          "segments": [
            { "videoId": "tt0133093", "start": 10, "end": 40, "label": "Intro" }
          ]
        }
        """;

    [Fact]
    public async Task GetFullExport_FollowsNextCursor()
    {
        var handler = new StubHandler(req =>
            req.RequestUri!.Query.Contains("cursor=2") ? Stub.Json(ExportPage2) : Stub.Json(ExportPage1));
        var all = await Stub.Client(handler).GetFullExportAsync();

        Assert.Equal(3, all.Count);
        Assert.Equal(2, handler.Requests.Count);
        Assert.Contains(handler.Requests, r => r.RequestUri!.AbsolutePath == "/api/v1/segments/export");
    }

    [Fact]
    public async Task GetAllChanges_SendsSinceAndParsesPage()
    {
        var handler = new StubHandler(_ => Stub.Json(ExportPage2));
        var since = new DateTimeOffset(2026, 12, 1, 0, 0, 0, TimeSpan.Zero);
        var changes = await Stub.Client(handler).GetAllChangesAsync(since);

        Assert.Single(changes);
        var request = Assert.Single(handler.Requests);
        Assert.Equal("/api/v1/segments/changes", request.RequestUri!.AbsolutePath);
        Assert.Contains("since=", request.RequestUri.Query);
    }

    [Fact]
    public void Constructor_NormalizesBaseUrlAndDefaultsKey()
    {
        var handler = new StubHandler(_ => Stub.Json("[]"));
        var client = new IntroHaterClient(new HttpClient(handler), "https://introhater.example///", "  ");
        Assert.Equal("https://introhater.example", client.BaseUrl);
        Assert.Equal(IntroHaterClient.DefaultPublicApiKey, client.ApiKey);
    }
}
