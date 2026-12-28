using System.Net.Http.Headers;
using System.Text;
using System.Text.Json.Serialization;
using System.Text.Json;
using Jellyfin.Plugin.IntroHater.Core;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.IntroHater.Api;

/// <summary>
/// Thin client for the IntroHater v1 API.
///
/// Verified against the server source
/// (<c>src/routes/v1.js</c>, <c>src/middleware/apiAuth.js</c>,
/// <c>src/config/swagger-config.js</c>):
/// <list type="bullet">
/// <item>Auth: API key in the <c>X-API-Key</c> request header; the key needs
/// the <c>read:segments</c> permission.</item>
/// <item><c>GET /api/v1/segments/{videoId}</c> → bare JSON array of segments
/// (200), <c>{ "error": ... }</c> on failure.</item>
/// <item><c>GET /api/v1/segments/export?limit=&amp;cursor=</c> and
/// <c>GET /api/v1/segments/changes?since=&amp;limit=&amp;cursor=</c> →
/// <c>{ generatedAt, total, count, nextCursor, segments: [...] }</c>.</item>
/// </list>
/// Per-item lookups are rate-limited server-side to 100 requests / 15 min per
/// key (sync endpoints: 600 / 15 min), so callers should cache.
/// </summary>
public sealed class IntroHaterClient
{
    /// <summary>The API-key header name the IntroHater server expects.</summary>
    public const string ApiKeyHeader = "X-API-Key";

    /// <summary>
    /// The client-family header name. The server uses it to label
    /// analytics and duration observations; it grants nothing.
    /// </summary>
    public const string ClientHeader = "X-IH-Client";

    /// <summary>
    /// The file-duration header name (duration capture, Phase 0). When
    /// the caller knows the item's runtime, it rides along on segment
    /// fetches so the server can record which release durations exist
    /// for the episode. Observational only; the response is unchanged.
    /// </summary>
    public const string FileDurationHeader = "X-IH-File-Duration";

    /// <summary>
    /// The server's built-in public client key (see
    /// <c>ALLOWED_PUBLIC_KEYS</c> in <c>src/middleware/apiAuth.js</c>):
    /// read-only <c>read:segments</c>, shipped with the mpv client. Used only
    /// as the out-of-the-box default; users can substitute a personal key.
    /// </summary>
    public const string DefaultPublicApiKey = "introhater_mpv_client";

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
    };

    private readonly HttpClient _httpClient;
    private readonly ILogger? _logger;

    /// <summary>
    /// Initializes a new instance of the <see cref="IntroHaterClient"/> class.
    /// </summary>
    /// <param name="httpClient">HTTP client (from <c>IHttpClientFactory</c> in the plugin; a plain instance in tests).</param>
    /// <param name="baseUrl">IntroHater base URL, e.g. <c>https://introhater.com</c>.</param>
    /// <param name="apiKey">API key with <c>read:segments</c>.</param>
    /// <param name="logger">Optional logger.</param>
    public IntroHaterClient(HttpClient httpClient, string baseUrl, string? apiKey, ILogger? logger = null)
    {
        _httpClient = httpClient;
        _logger = logger;
        BaseUrl = (string.IsNullOrWhiteSpace(baseUrl) ? "https://introhater.com" : baseUrl).TrimEnd('/');
        ApiKey = string.IsNullOrWhiteSpace(apiKey) ? DefaultPublicApiKey : apiKey.Trim();
    }

    /// <summary>Gets the normalized base URL (no trailing slash).</summary>
    public string BaseUrl { get; }

    /// <summary>Gets the API key in use.</summary>
    public string ApiKey { get; }

    /// <summary>
    /// Fetches the segments for one video id.
    /// </summary>
    /// <param name="videoId">IntroHater video id, e.g. <c>tt0903747:1:1</c>.</param>
    /// <param name="cancellationToken">Cancellation token.</param>
    /// <param name="fileDurationSec">Optional runtime of the item's file in seconds (duration capture, Phase 0); sent as a header when known.</param>
    /// <returns>The segments (empty when the item has none).</returns>
    /// <exception cref="HttpRequestException">The server returned a non-success status.</exception>
    /// <exception cref="JsonException">The response was not valid segment JSON.</exception>
    public async Task<IReadOnlyList<IntroHaterSegment>> GetSegmentsAsync(string videoId, CancellationToken cancellationToken = default, double? fileDurationSec = null)
    {
        var url = $"{BaseUrl}/api/v1/segments/{Uri.EscapeDataString(videoId)}";
        using var response = await SendAsync(url, cancellationToken, fileDurationSec).ConfigureAwait(false);
        await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false);
        var segments = await JsonSerializer
            .DeserializeAsync<List<IntroHaterSegment>>(stream, JsonOptions, cancellationToken)
            .ConfigureAwait(false);
        return segments ?? (IReadOnlyList<IntroHaterSegment>)Array.Empty<IntroHaterSegment>();
    }

    /// <summary>
    /// Reports a playback start to the events endpoint
    /// (<c>POST /api/v1/events</c>, server: <c>src/routes/events.js</c>).
    /// Auth matches the public read routes, so the configured key (or
    /// the built-in public key) is accepted. The payload is only the
    /// event kind, the IntroHater video id, the client family
    /// (<c>jellyfin</c> — the one value the server accepts for this
    /// plugin), this plugin's version and — since 1.0.2 — the
    /// anonymous install token: no user, device or session data ever
    /// leaves the server.
    ///
    /// Failure contract: this method <b>never throws</b>. Telemetry is
    /// best-effort; any network error or non-success status is logged
    /// at debug and reported as <c>false</c>.
    /// </summary>
    /// <param name="videoId">IntroHater video id of the item starting playback.</param>
    /// <param name="clientVersion">Plugin version string (e.g. <c>1.0.0</c>).</param>
    /// <param name="installToken">
    /// Anonymous install token (see <see cref="InstallToken"/>), or
    /// null to send the pre-1.0.2 payload shape unchanged.
    /// </param>
    /// <param name="cancellationToken">Cancellation token.</param>
    /// <returns>True when the server accepted the event (2xx).</returns>
    public async Task<bool> ReportPlayAsync(string videoId, string clientVersion, string? installToken = null, CancellationToken cancellationToken = default)
    {
        try
        {
            var url = $"{BaseUrl}/api/v1/events";
            var payload = new PlayEventPayload("play", videoId, "jellyfin", clientVersion, installToken);
            var json = JsonSerializer.Serialize(payload, JsonOptions);
            using var request = new HttpRequestMessage(HttpMethod.Post, url);
            request.Headers.TryAddWithoutValidation(ApiKeyHeader, ApiKey);
            request.Content = new StringContent(json, Encoding.UTF8, "application/json");

            using var response = await _httpClient
                .SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken)
                .ConfigureAwait(false);
            if (response.IsSuccessStatusCode)
            {
                return true;
            }

            _logger?.LogDebug("IntroHater event report to {Url} answered HTTP {Status}", url, (int)response.StatusCode);
            return false;
        }
        catch (Exception ex)
        {
            _logger?.LogDebug(ex, "IntroHater event report for {VideoId} failed; dropping it", videoId);
            return false;
        }
    }

    /// <summary>Wire shape for <c>POST /api/v1/events</c> (play events only).</summary>
    private sealed record PlayEventPayload(
        [property: JsonPropertyName("type")] string Type,
        [property: JsonPropertyName("videoId")] string VideoId,
        [property: JsonPropertyName("client")] string Client,
        [property: JsonPropertyName("clientVersion")] string ClientVersion,
        [property: JsonPropertyName("installToken"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? InstallToken);

    /// <summary>
    /// Fetches one page of the bulk export.
    /// </summary>
    /// <param name="cursor">Offset cursor from the previous page's <c>nextCursor</c> (0 for the first page).</param>
    /// <param name="limit">Page size (server clamps to 1..5000).</param>
    /// <param name="cancellationToken">Cancellation token.</param>
    /// <returns>The export page.</returns>
    public async Task<IntroHaterSegmentPage> GetExportPageAsync(int cursor, int limit = 5000, CancellationToken cancellationToken = default)
    {
        var url = $"{BaseUrl}/api/v1/segments/export?limit={limit}&cursor={cursor}";
        return await GetPageAsync(url, cancellationToken).ConfigureAwait(false);
    }

    /// <summary>
    /// Fetches one page of the delta-sync feed (segments created at/after <paramref name="since"/>).
    /// </summary>
    /// <param name="since">Only segments created at or after this instant are returned.</param>
    /// <param name="cursor">Offset cursor from the previous page's <c>nextCursor</c> (0 for the first page).</param>
    /// <param name="limit">Page size (server clamps to 1..5000).</param>
    /// <param name="cancellationToken">Cancellation token.</param>
    /// <returns>The changes page.</returns>
    public async Task<IntroHaterSegmentPage> GetChangesPageAsync(DateTimeOffset since, int cursor, int limit = 5000, CancellationToken cancellationToken = default)
    {
        var sinceParam = Uri.EscapeDataString(since.UtcDateTime.ToString("o", System.Globalization.CultureInfo.InvariantCulture));
        var url = $"{BaseUrl}/api/v1/segments/changes?since={sinceParam}&limit={limit}&cursor={cursor}";
        return await GetPageAsync(url, cancellationToken).ConfigureAwait(false);
    }

    /// <summary>
    /// Downloads the full export, following <c>nextCursor</c> to the end.
    /// </summary>
    /// <param name="cancellationToken">Cancellation token.</param>
    /// <returns>All segments, flat.</returns>
    public async Task<IReadOnlyList<IntroHaterSegment>> GetFullExportAsync(CancellationToken cancellationToken = default)
    {
        var all = new List<IntroHaterSegment>();
        int? cursor = 0;
        while (cursor is not null)
        {
            var page = await GetExportPageAsync(cursor.Value, 5000, cancellationToken).ConfigureAwait(false);
            all.AddRange(page.Segments);
            cursor = page.NextCursor;
        }

        return all;
    }

    /// <summary>
    /// Downloads all changes since <paramref name="since"/>, following <c>nextCursor</c>.
    /// </summary>
    /// <param name="since">Delta watermark.</param>
    /// <param name="cancellationToken">Cancellation token.</param>
    /// <returns>All changed segments, flat.</returns>
    public async Task<IReadOnlyList<IntroHaterSegment>> GetAllChangesAsync(DateTimeOffset since, CancellationToken cancellationToken = default)
    {
        var all = new List<IntroHaterSegment>();
        int? cursor = 0;
        while (cursor is not null)
        {
            var page = await GetChangesPageAsync(since, cursor.Value, 5000, cancellationToken).ConfigureAwait(false);
            all.AddRange(page.Segments);
            cursor = page.NextCursor;
        }

        return all;
    }

    private async Task<IntroHaterSegmentPage> GetPageAsync(string url, CancellationToken cancellationToken)
    {
        using var response = await SendAsync(url, cancellationToken).ConfigureAwait(false);
        await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false);
        var page = await JsonSerializer
            .DeserializeAsync<IntroHaterSegmentPage>(stream, JsonOptions, cancellationToken)
            .ConfigureAwait(false);
        return page ?? new IntroHaterSegmentPage();
    }

    private async Task<HttpResponseMessage> SendAsync(string url, CancellationToken cancellationToken, double? fileDurationSec = null)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        request.Headers.TryAddWithoutValidation(ClientHeader, "jellyfin");
        if (fileDurationSec is > 0)
        {
            request.Headers.TryAddWithoutValidation(
                FileDurationHeader,
                fileDurationSec.Value.ToString("F1", System.Globalization.CultureInfo.InvariantCulture));
        }

        request.Headers.TryAddWithoutValidation(ApiKeyHeader, ApiKey);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));

        var response = await _httpClient.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode)
        {
            var status = (int)response.StatusCode;
            response.Dispose();
            _logger?.LogWarning("IntroHater API request to {Url} failed with HTTP {Status}", url, status);
            throw new HttpRequestException($"IntroHater API returned HTTP {status} for {url}", null, response.StatusCode);
        }

        return response;
    }
}
