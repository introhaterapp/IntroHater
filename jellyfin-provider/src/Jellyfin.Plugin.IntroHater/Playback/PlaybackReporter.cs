using Jellyfin.Plugin.IntroHater.Api;
using Jellyfin.Plugin.IntroHater.Configuration;
using Jellyfin.Plugin.IntroHater.Core;
using Jellyfin.Plugin.IntroHater.Providers;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Movies;
using MediaBrowser.Controller.Entities.TV;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Session;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.IntroHater.Playback;

/// <summary>
/// Reports playback starts to the IntroHater events endpoint
/// (<c>POST /api/v1/events</c>) so the database can see which titles
/// Jellyfin users actually play — the one signal the segment provider
/// cannot observe, because Jellyfin asks it for segments at scan /
/// playback-prep time, not when a user presses play.
///
/// The hook is Jellyfin's own session event:
/// <see cref="ISessionManager.PlaybackStart"/> fires once when a
/// session starts playing an item (a resume fires it again, which is
/// a genuine new play). The reporter itself is an
/// <see cref="IHostedService"/> — the 10.10 replacement for the
/// removed <c>IServerEntryPoint</c> — registered from
/// <see cref="PluginServiceRegistrator"/>. The report carries only
/// the item's IntroHater video id and the plugin version — no user,
/// device, session or library data.
///
/// Failure contract: reporting is fire-and-forget off the event
/// handler and <see cref="IntroHaterClient.ReportPlayAsync"/> never
/// throws, so a down IntroHater server can never delay or break
/// playback.
///
/// The item → video-id mapping mirrors
/// <see cref="IntroHaterMediaSegmentProvider"/> (same
/// <see cref="VideoIdBuilder"/> primitives, same series-IMDb
/// resolution); it is duplicated rather than shared so the shipping
/// provider's behaviour stays exactly as released.
/// </summary>
public sealed class PlaybackReporter : IHostedService, IDisposable
{
    private readonly ISessionManager _sessionManager;
    private readonly ILibraryManager _libraryManager;
    private readonly IHttpClientFactory _httpClientFactory;
    private readonly ILogger<PlaybackReporter> _logger;

    /// <summary>
    /// Initializes a new instance of the <see cref="PlaybackReporter"/> class.
    /// </summary>
    /// <param name="sessionManager">Jellyfin session manager (playback events).</param>
    /// <param name="libraryManager">Jellyfin library manager (series lookup by id).</param>
    /// <param name="httpClientFactory">HTTP client factory.</param>
    /// <param name="logger">Logger.</param>
    public PlaybackReporter(
        ISessionManager sessionManager,
        ILibraryManager libraryManager,
        IHttpClientFactory httpClientFactory,
        ILogger<PlaybackReporter> logger)
    {
        _sessionManager = sessionManager;
        _libraryManager = libraryManager;
        _httpClientFactory = httpClientFactory;
        _logger = logger;
    }

    /// <inheritdoc />
    public Task StartAsync(CancellationToken cancellationToken)
    {
        _sessionManager.PlaybackStart += OnPlaybackStart;
        return Task.CompletedTask;
    }

    /// <inheritdoc />
    public Task StopAsync(CancellationToken cancellationToken)
    {
        _sessionManager.PlaybackStart -= OnPlaybackStart;
        return Task.CompletedTask;
    }

    /// <inheritdoc />
    public void Dispose()
    {
        _sessionManager.PlaybackStart -= OnPlaybackStart;
    }

    private void OnPlaybackStart(object? sender, PlaybackProgressEventArgs e)
    {
        // Fire-and-forget: never block the session thread on telemetry.
        _ = ReportAsync(e.Item);
    }

    private async Task ReportAsync(BaseItem? item)
    {
        try
        {
            if (item is null)
            {
                return;
            }

            var videoId = BuildVideoId(item);
            if (videoId is null)
            {
                return;
            }

            var config = Plugin.Instance?.Configuration ?? new PluginConfiguration();
            var client = new IntroHaterClient(
                _httpClientFactory.CreateClient(IntroHaterMediaSegmentProvider.HttpClientName),
                config.IntroHaterBaseUrl,
                config.ApiKey,
                _logger);
            var version = typeof(Plugin).Assembly.GetName().Version?.ToString(3) ?? "1.0.0";
            var installToken = InstallToken.EnsureToken();
            await client.ReportPlayAsync(videoId, version, installToken).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            // ReportPlayAsync already swallows its own failures; this
            // guard covers everything around it (config, DI leftovers).
            _logger.LogDebug(ex, "IntroHater: play report failed before it could be sent");
        }
    }

    private string? BuildVideoId(BaseItem item)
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
}
