using System.Collections.Concurrent;
using System.Text.Json;

namespace Jellyfin.Plugin.IntroHater.Core;

/// <summary>
/// Thread-safe local segment cache, keyed by IntroHater video id.
///
/// Two writers feed it:
/// <list type="bullet">
/// <item>the provider, caching per-item lookups it fetched live (including
/// negative results, so a missing episode is not re-fetched on every scan);</item>
/// <item>the optional sync task, which bulk-loads the export endpoint and
/// then applies <c>/segments/changes</c> deltas.</item>
/// </list>
/// The store can persist to / load from a single JSON file
/// (<c>{ "videoId": [ segments... ] }</c>) so a sync survives restarts.
/// All operations are best-effort: persistence failures are swallowed by
/// callers, never surfaced into playback.
/// </summary>
public sealed class SegmentStore
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
    };

    private readonly ConcurrentDictionary<string, IReadOnlyList<IntroHaterSegment>> _byVideoId = new(StringComparer.Ordinal);

    /// <summary>Gets the number of video ids currently cached.</summary>
    public int Count => _byVideoId.Count;

    /// <summary>Gets the total number of cached segments.</summary>
    public int SegmentCount => _byVideoId.Values.Sum(v => v.Count);

    /// <summary>
    /// Looks up the segments for a video id.
    /// </summary>
    /// <param name="videoId">IntroHater video id.</param>
    /// <param name="segments">The cached segments (possibly an empty list for a known miss).</param>
    /// <returns>True when the video id is present in the store (even with zero segments).</returns>
    public bool TryGet(string videoId, out IReadOnlyList<IntroHaterSegment> segments)
        => _byVideoId.TryGetValue(videoId, out segments!);

    /// <summary>
    /// Enumerates the video ids currently in the store (snapshot).
    /// </summary>
    /// <returns>The cached video ids.</returns>
    public IReadOnlyCollection<string> EnumerateVideoIds() => _byVideoId.Keys.ToArray();

    /// <summary>
    /// Stores (replacing) the segment list for one video id.
    /// </summary>
    /// <param name="videoId">IntroHater video id.</param>
    /// <param name="segments">Segments for the video id.</param>
    public void Set(string videoId, IReadOnlyList<IntroHaterSegment> segments)
        => _byVideoId[videoId] = segments;

    /// <summary>
    /// Merges a flat list of segments (export/changes shape, each carrying its
    /// own <see cref="IntroHaterSegment.VideoId"/>) into the store. Segments
    /// are grouped by video id; for each affected video id the incoming
    /// segments are merged with the cached ones, de-duplicated on
    /// (start, end, label). Segments without a video id are ignored.
    /// </summary>
    /// <param name="flatSegments">Flat segment list from an export or delta page.</param>
    /// <returns>The number of video ids touched.</returns>
    public int MergeFlat(IEnumerable<IntroHaterSegment> flatSegments)
    {
        var grouped = flatSegments
            .Where(s => !string.IsNullOrWhiteSpace(s.VideoId))
            .GroupBy(s => s.VideoId!, StringComparer.Ordinal);

        var touched = 0;
        foreach (var group in grouped)
        {
            var incoming = group.ToList();
            _byVideoId.AddOrUpdate(
                group.Key,
                incoming,
                (_, existing) =>
                {
                    var merged = existing.ToList();
                    foreach (var segment in incoming)
                    {
                        var duplicate = merged.Any(m =>
                            m.Start == segment.Start && m.End == segment.End
                            && string.Equals(m.Label, segment.Label, StringComparison.OrdinalIgnoreCase));
                        if (!duplicate)
                        {
                            merged.Add(segment);
                        }
                    }

                    return merged;
                });
            touched++;
        }

        return touched;
    }

    /// <summary>
    /// Replaces the whole store with a flat segment list (full-export semantics).
    /// </summary>
    /// <param name="flatSegments">The complete export.</param>
    public void ReplaceAll(IEnumerable<IntroHaterSegment> flatSegments)
    {
        _byVideoId.Clear();
        MergeFlat(flatSegments);
    }

    /// <summary>
    /// Serializes the store to a JSON file. Throws on IO failure; callers
    /// that must not fail (the sync task) catch.
    /// </summary>
    /// <param name="path">Destination file path.</param>
    /// <param name="cancellationToken">Cancellation token.</param>
    /// <returns>A task.</returns>
    public async Task SaveAsync(string path, CancellationToken cancellationToken = default)
    {
        var snapshot = new Dictionary<string, IReadOnlyList<IntroHaterSegment>>(_byVideoId);
        await using var stream = File.Create(path);
        await JsonSerializer.SerializeAsync(stream, snapshot, JsonOptions, cancellationToken).ConfigureAwait(false);
    }

    /// <summary>
    /// Loads a store previously written by <see cref="SaveAsync"/>.
    /// </summary>
    /// <param name="path">Source file path.</param>
    /// <param name="cancellationToken">Cancellation token.</param>
    /// <returns>The loaded store, or an empty store when the file does not exist.</returns>
    /// <exception cref="JsonException">The file exists but is not valid store JSON.</exception>
    public static async Task<SegmentStore> LoadAsync(string path, CancellationToken cancellationToken = default)
    {
        var store = new SegmentStore();
        if (!File.Exists(path))
        {
            return store;
        }

        await using var stream = File.OpenRead(path);
        var data = await JsonSerializer
            .DeserializeAsync<Dictionary<string, List<IntroHaterSegment>>>(stream, JsonOptions, cancellationToken)
            .ConfigureAwait(false);
        if (data is not null)
        {
            foreach (var (videoId, segments) in data)
            {
                store.Set(videoId, segments);
            }
        }

        return store;
    }
}
