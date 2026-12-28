using System.Net;
using System.Text;
using Jellyfin.Plugin.IntroHater.Api;
using Xunit;

namespace Jellyfin.Plugin.IntroHater.Tests;

/// <summary>
/// Stub handler that also captures request bodies (the shared
/// <see cref="StubHandler"/> only records headers).
/// </summary>
internal sealed class BodyRecordingHandler : HttpMessageHandler
{
    private readonly Func<HttpRequestMessage, HttpResponseMessage> _responder;

    public BodyRecordingHandler(Func<HttpRequestMessage, HttpResponseMessage> responder)
    {
        _responder = responder;
    }

    public List<(string Method, string Path, string? ApiKey, string Body)> Requests { get; } = new();

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var body = request.Content is null
            ? string.Empty
            : await request.Content.ReadAsStringAsync(cancellationToken);
        var apiKey = request.Headers.TryGetValues(IntroHaterClient.ApiKeyHeader, out var values)
            ? string.Join(",", values)
            : null;
        Requests.Add((request.Method.Method, request.RequestUri!.AbsolutePath, apiKey, body));
        return _responder(request);
    }
}

public class EventReportTests
{
    [Fact]
    public async Task ReportPlay_PostsPlayEventJsonAndReturnsTrueOn202()
    {
        var handler = new BodyRecordingHandler(_ => new HttpResponseMessage(HttpStatusCode.Accepted));
        var client = new IntroHaterClient(new HttpClient(handler), "https://introhater.example/", "test-key");

        var ok = await client.ReportPlayAsync("tt0903747:1:1", "1.0.0");

        Assert.True(ok);
        var (method, path, apiKey, body) = Assert.Single(handler.Requests);
        Assert.Equal("POST", method);
        Assert.Equal("/api/v1/events", path);
        Assert.Equal("test-key", apiKey);
        // The exact wire shape src/routes/events.js accepts.
        Assert.Contains("\"type\":\"play\"", body);
        Assert.Contains("\"videoId\":\"tt0903747:1:1\"", body);
        Assert.Contains("\"client\":\"jellyfin\"", body);
        Assert.Contains("\"clientVersion\":\"1.0.0\"", body);
    }

    [Fact]
    public async Task ReportPlay_WithInstallToken_IncludesItInThePayload()
    {
        var handler = new BodyRecordingHandler(_ => new HttpResponseMessage(HttpStatusCode.Accepted));
        var client = new IntroHaterClient(new HttpClient(handler), "https://introhater.example/", "test-key");
        const string token = "0123456789abcdef0123456789abcdef";

        var ok = await client.ReportPlayAsync("tt0903747:1:1", "1.0.2", token);

        Assert.True(ok);
        var (_, _, _, body) = Assert.Single(handler.Requests);
        Assert.Contains("\"installToken\":\"" + token + "\"", body);
    }

    [Fact]
    public async Task ReportPlay_WithoutInstallToken_OmitsTheFieldEntirely()
    {
        var handler = new BodyRecordingHandler(_ => new HttpResponseMessage(HttpStatusCode.Accepted));
        var client = new IntroHaterClient(new HttpClient(handler), "https://introhater.example/", "test-key");

        var ok = await client.ReportPlayAsync("tt0903747:1:1", "1.0.2");

        Assert.True(ok);
        var (_, _, _, body) = Assert.Single(handler.Requests);
        Assert.DoesNotContain("installToken", body);
    }

    [Fact]
    public async Task ReportPlay_ServerError_ReturnsFalseWithoutThrowing()
    {
        var handler = new BodyRecordingHandler(_ => new HttpResponseMessage(HttpStatusCode.InternalServerError));
        var client = new IntroHaterClient(new HttpClient(handler), "https://introhater.example/", "test-key");

        var ok = await client.ReportPlayAsync("tt0903747:1:1", "1.0.0");

        Assert.False(ok);
    }

    [Fact]
    public async Task ReportPlay_RateLimited_ReturnsFalseWithoutThrowing()
    {
        var handler = new BodyRecordingHandler(_ => new HttpResponseMessage(HttpStatusCode.TooManyRequests));
        var client = new IntroHaterClient(new HttpClient(handler), "https://introhater.example/", "test-key");

        var ok = await client.ReportPlayAsync("tt0903747:1:1", "1.0.0");

        Assert.False(ok);
    }

    [Fact]
    public async Task ReportPlay_NetworkFailure_ReturnsFalseWithoutThrowing()
    {
        var handler = new BodyRecordingHandler(_ => throw new HttpRequestException("connection refused"));
        var client = new IntroHaterClient(new HttpClient(handler), "https://introhater.example/", "test-key");

        var ok = await client.ReportPlayAsync("tt0903747:1:1", "1.0.0");

        Assert.False(ok);
    }
}
