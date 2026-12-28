using System.Globalization;
using Jellyfin.Plugin.IntroHater.Api;
using Jellyfin.Plugin.IntroHater.Core;
using Jellyfin.Plugin.IntroHater.Providers;
using MediaBrowser.Model.Tasks;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.IntroHater.ScheduledTasks;

/// <summary>
/// Optional scheduled task that mirrors the IntroHater database into the
/// local <see cref="SegmentStore"/> so the provider can answer without a
/// per-item HTTP call:
///
/// <list type="bullet">
/// <item>first run (or no watermark): full download via
/// <c>GET /api/v1/segments/export</c> (cursor-paginated, 5000/page);</item>
/// <item>later runs: delta via <c>GET /api/v1/segments/changes?since={watermark}</c>.</item>
/// </list>
///
/// The store is persisted to <c>introhater-segments.json</c> in the plugin
/// data folder and the watermark to <c>introhater-lastsync.txt</c>.
/// Known server limitation (documented on the endpoint): segments carry no
/// per-segment <c>updatedAt</c>, so edits/votes on older segments do not
/// appear in the delta feed — delete the two cache files (or the plugin data
/// folder) to force a full re-export.
///
/// The task is <b>not required</b> for the plugin to work: without it, the
/// provider falls back to cached live per-item lookups.
/// </summary>
public sealed class SyncSegmentsTask : IScheduledTask
{
    private readonly IHttpClientFactory _httpClientFactory;
    private readonly SegmentStore _store;
    private readonly ILogger<SyncSegmentsTask> _logger;

    /// <summary>
    /// Initializes a new instance of the <see cref="SyncSegmentsTask"/> class.
    /// </summary>
    /// <param name="httpClientFactory">HTTP client factory.</param>
    /// <param name="store">Shared local segment cache.</param>
    /// <param name="logger">Logger.</param>
    public SyncSegmentsTask(
        IHttpClientFactory httpClientFactory,
        SegmentStore store,
        ILogger<SyncSegmentsTask> logger)
    {
        _httpClientFactory = httpClientFactory;
        _store = store;
        _logger = logger;
    }

    /// <inheritdoc />
    public string Name => "Sync IntroHater segments";

    /// <inheritdoc />
    public string Key => "IntroHaterSyncSegments";

    /// <inheritdoc />
    public string Description =>
        "Downloads the IntroHater segment database (full export first, then deltas) into the local cache used by the IntroHater media segment provider.";

    /// <inheritdoc />
    public string Category => "IntroHater";

    /// <inheritdoc />
    public IEnumerable<TaskTriggerInfo> GetDefaultTriggers()
    {
        return new[]
        {
            new TaskTriggerInfo
            {
#if NET10_0
                // Jellyfin 12 replaced the string trigger constants with
                // the TaskTriggerInfoType enum.
                Type = TaskTriggerInfoType.DailyTrigger,
#else
                Type = TaskTriggerInfo.TriggerDaily,
#endif
                TimeOfDayTicks = TimeSpan.FromHours(3).Ticks,
            },
        };
    }

    /// <inheritdoc />
    public async Task ExecuteAsync(IProgress<double> progress, CancellationToken cancellationToken)
    {
        var plugin = Plugin.Instance
            ?? throw new InvalidOperationException("IntroHater plugin instance is not available");
        var config = plugin.Configuration;
        var client = new IntroHaterClient(
            _httpClientFactory.CreateClient(IntroHaterMediaSegmentProvider.HttpClientName),
            config.IntroHaterBaseUrl,
            config.ApiKey,
            _logger);

        // Watermark = start of this sync, so anything created while we
        // download is picked up by the next delta run.
        var syncStartedAt = DateTimeOffset.UtcNow;
        var lastSync = await ReadLastSyncAsync(plugin.SyncStatePath, cancellationToken).ConfigureAwait(false);

        progress.Report(0);
        if (lastSync is null)
        {
            _logger.LogInformation("IntroHater sync: no watermark found, running full export");
            var all = await client.GetFullExportAsync(cancellationToken).ConfigureAwait(false);
            _store.ReplaceAll(all);
            _logger.LogInformation("IntroHater sync: full export loaded {Count} segments", all.Count);
        }
        else
        {
            var changes = await client.GetAllChangesAsync(lastSync.Value, cancellationToken).ConfigureAwait(false);
            var touched = _store.MergeFlat(changes);
            _logger.LogInformation(
                "IntroHater sync: delta since {Since} applied {Count} segments across {Touched} video ids",
                lastSync.Value,
                changes.Count,
                touched);
        }

        progress.Report(50);

        Directory.CreateDirectory(plugin.DataFolderPath);
        await _store.SaveAsync(plugin.SegmentCachePath, cancellationToken).ConfigureAwait(false);
        await File.WriteAllTextAsync(
            plugin.SyncStatePath,
            syncStartedAt.ToString("o", CultureInfo.InvariantCulture),
            cancellationToken).ConfigureAwait(false);

        progress.Report(100);
    }

    private async Task<DateTimeOffset?> ReadLastSyncAsync(string path, CancellationToken cancellationToken)
    {
        try
        {
            if (!File.Exists(path))
            {
                return null;
            }

            var text = await File.ReadAllTextAsync(path, cancellationToken).ConfigureAwait(false);
            return DateTimeOffset.TryParse(text.Trim(), CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var value)
                ? value
                : null;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "IntroHater sync: could not read watermark file {Path}; falling back to full export", path);
            return null;
        }
    }
}
