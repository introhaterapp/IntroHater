using Jellyfin.Plugin.IntroHater.Api;
using Jellyfin.Plugin.IntroHater.Configuration;
using Jellyfin.Plugin.IntroHater.Core;
using MediaBrowser.Controller;
#if NET10_0
using MediaBrowser.Controller.MediaSegments;
#endif
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Movies;
using MediaBrowser.Controller.Entities.TV;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model;
using MediaBrowser.Model.MediaSegments;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.IntroHater.Providers;

/// <summary>
/// Jellyfin media segment provider backed by the IntroHater database.
///
/// For each supported item it builds the IntroHater video id
/// (episodes: <c>{seriesImdb}:{season}:{episode}</c>; movies: bare IMDb id),
/// serves segments from the local <see cref="SegmentStore"/> when the sync
/// task has populated it, and otherwise does one live
/// <c>GET /api/v1/segments/{videoId}</c> lookup (cached afterwards,
/// including negative results).
///
/// Failure contract: this provider <b>never throws</b>. Any HTTP error,
/// parse error, missing metadata or misconfiguration is logged and turned
/// into an empty segment list, so a broken IntroHater server can never break
/// a library scan or playback.
/// </summary>
public sealed class IntroHaterMediaSegmentProvider : IMediaSegmentProvider
{
    /// <summary>The named <see cref="HttpClient"/> used for IntroHater API calls.</summary>
    public const string HttpClientName = "IntroHater";

    private readonly ILibraryManager _libraryManager;
    private readonly IHttpClientFactory _httpClientFactory;
    private readonly SegmentStore _store;
    private readonly ILogger<IntroHaterMediaSegmentProvider> _logger;
    private readonly SemaphoreSlim _storeLoadLock = new(1, 1);
    private bool _storeLoadedFromDisk;

    /// <summary>
    /// Initializes a new instance of the <see cref="IntroHaterMediaSegmentProvider"/> class.
    /// </summary>
    /// <param name="libraryManager">Jellyfin library manager (item lookup by id).</param>
    /// <param name="httpClientFactory">HTTP client factory.</param>
    /// <param name="store">Shared local segment cache (also used by the sync task).</param>
    /// <param name="logger">Logger.</param>
    public IntroHaterMediaSegmentProvider(
        ILibraryManager libraryManager,
        IHttpClientFactory httpClientFactory,
        SegmentStore store,
        ILogger<IntroHaterMediaSegmentProvider> logger)
    {
        _libraryManager = libraryManager;
        _httpClientFactory = httpClientFactory;
        _store = store;
        _logger = logger;
    }

    /// <inheritdoc />
    public string Name => "IntroHater";

    /// <inheritdoc />
    public ValueTask<bool> Supports(BaseItem item)
        => new(item is Episode or Movie);

    /// <inheritdoc />
    public async Task<IReadOnlyList<MediaSegmentDto>> GetMediaSegments(
        MediaSegmentGenerationRequest request,
        CancellationToken cancellationToken)
    {
        try
        {
            var item = _libraryManager.GetItemById(request.ItemId);
            if (item is null)
            {
                return Array.Empty<MediaSegmentDto>();
            }

            var videoId = BuildVideoId(item);
            if (videoId is null)
            {
                _logger.LogDebug(
                    "IntroHater: no video id for item {ItemId} ({ItemType}) — missing IMDb id or season/episode numbers",
                    item.Id,
                    item.GetType().Name);
                return Array.Empty<MediaSegmentDto>();
            }

            await EnsureStoreLoadedAsync(cancellationToken).ConfigureAwait(false);
            if (_store.TryGet(videoId, out var cached))
            {
                return SegmentMapper.Map(item.Id, cached);
            }

            var config = GetConfiguration();
            if (!config.EnableLiveLookup)
            {
                return Array.Empty<MediaSegmentDto>();
            }

            var client = CreateClient(config);
            // Duration capture (Phase 0): the item's runtime rides
            // along on the fetch when Jellyfin knows it.
            double? fileDurationSec = item.RunTimeTicks is > 0
                ? item.RunTimeTicks.Value / (double)TimeSpan.TicksPerSecond
                : null;
            var segments = await client.GetSegmentsAsync(videoId, cancellationToken, fileDurationSec).ConfigureAwait(false);
            _store.Set(videoId, segments);
            _logger.LogDebug("IntroHater: {Count} segment(s) for {VideoId}", segments.Count, videoId);
            return SegmentMapper.Map(item.Id, segments);
        }
        catch (Exception ex)
        {
            // Deliberately catch-all: a provider failure must never fail the
            // caller's scan. Logged at warning so it is visible in server logs.
            _logger.LogWarning(ex, "IntroHater: failed to get segments for item {ItemId}; returning none", request.ItemId);
            return Array.Empty<MediaSegmentDto>();
        }
    }

#if NET10_0
    /// <inheritdoc />
    public Task CleanupExtractedData(Guid itemId, CancellationToken cancellationToken)
    {
        // Jellyfin 12 added this hook for providers that extract and cache
        // per-item data on disk (e.g. audio fingerprints) so it can be
        // removed when the item goes away. IntroHater extracts nothing:
        // segments come from the IntroHater API or the synced local cache,
        // neither of which is keyed to extracted per-item files. No-op.
        return Task.CompletedTask;
    }

#endif
    /// <summary>
    /// Builds the IntroHater video id for a Jellyfin item, or null when the
    /// item cannot be keyed. Internal (not private) so the mapping from
    /// Jellyfin item shapes to <see cref="VideoIdBuilder"/> inputs stays in
    /// one place; the pure string logic lives in <see cref="VideoIdBuilder"/>.
    /// </summary>
    /// <param name="item">The Jellyfin item.</param>
    /// <returns>The video id, or null.</returns>
    internal string? BuildVideoId(BaseItem item)
    {
        switch (item)
        {
            case Episode episode:
                return VideoIdBuilder.ForEpisode(
                    GetSeriesImdbId(episode),
                    episode.ParentIndexNumber,
                    episode.IndexNumber);
            case Movie movie:
                return VideoIdBuilder.ForMovie(GetProviderId(movie, "Imdb"));
            default:
                return null;
        }
    }

    private string? GetSeriesImdbId(Episode episode)
    {
        // Preferred: the Series item's own provider ids. Episode.ProviderIds
        // holds the *episode's* IMDb id, which IntroHater does not key on.
        try
        {
            var series = episode.Series;
            var fromProperty = series is null ? null : GetProviderId(series, "Imdb");
            if (fromProperty is not null)
            {
                return fromProperty;
            }
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "IntroHater: Episode.Series lookup failed for {ItemId}", episode.Id);
        }

        try
        {
            if (episode.SeriesId != Guid.Empty)
            {
                var seriesItem = _libraryManager.GetItemById(episode.SeriesId);
                return seriesItem is null ? null : GetProviderId(seriesItem, "Imdb");
            }
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "IntroHater: series lookup by id failed for {ItemId}", episode.Id);
        }

        return null;
    }

    private static string? GetProviderId(BaseItem item, string providerName)
    {
        if (item.ProviderIds is null)
        {
            return null;
        }

        foreach (var (key, value) in item.ProviderIds)
        {
            if (string.Equals(key, providerName, StringComparison.OrdinalIgnoreCase)
                && !string.IsNullOrWhiteSpace(value))
            {
                return value;
            }
        }

        return null;
    }

    private PluginConfiguration GetConfiguration()
        => Plugin.Instance?.Configuration ?? new PluginConfiguration();

    private IntroHaterClient CreateClient(PluginConfiguration config)
        => new(
            _httpClientFactory.CreateClient(HttpClientName),
            config.IntroHaterBaseUrl,
            config.ApiKey,
            _logger);

    private async Task EnsureStoreLoadedAsync(CancellationToken cancellationToken)
    {
        if (_storeLoadedFromDisk)
        {
            return;
        }

        await _storeLoadLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (_storeLoadedFromDisk)
            {
                return;
            }

            _storeLoadedFromDisk = true;
            var path = Plugin.Instance?.SegmentCachePath;
            if (path is not null && File.Exists(path) && _store.Count == 0)
            {
                var loaded = await SegmentStore.LoadAsync(path, cancellationToken).ConfigureAwait(false);
                if (loaded.Count > 0)
                {
                    // Fold the persisted cache into the shared store.
                    foreach (var videoId in loaded.EnumerateVideoIds())
                    {
                        if (loaded.TryGet(videoId, out var segments))
                        {
                            _store.Set(videoId, segments);
                        }
                    }

                    _logger.LogInformation("IntroHater: loaded {Count} cached video ids from disk", loaded.Count);
                }
            }
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "IntroHater: could not load persisted segment cache; continuing without it");
        }
        finally
        {
            _storeLoadLock.Release();
        }
    }
}
