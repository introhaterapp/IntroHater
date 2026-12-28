#if NET10_0
using Jellyfin.Database.Implementations.Enums;
#else
using Jellyfin.Data.Enums;
#endif
using MediaBrowser.Model.MediaSegments;

namespace Jellyfin.Plugin.IntroHater.Core;

/// <summary>
/// Maps IntroHater segments (seconds, free-form labels) to Jellyfin
/// <see cref="MediaSegmentDto"/> values (ticks, fixed <see cref="MediaSegmentType"/> enum).
///
/// Label mapping (case-insensitive):
/// <list type="bullet">
/// <item><c>Intro</c>, <c>OP</c>, <c>Opening</c> → <see cref="MediaSegmentType.Intro"/></item>
/// <item><c>Outro</c>, <c>Credits</c>, <c>ED</c>, <c>Ending</c>, <c>Closing</c> → <see cref="MediaSegmentType.Outro"/></item>
/// <item><c>Recap</c> → <see cref="MediaSegmentType.Recap"/></item>
/// <item><c>Preview</c> → <see cref="MediaSegmentType.Preview"/></item>
/// <item><c>Commercial</c> → <see cref="MediaSegmentType.Commercial"/></item>
/// <item>anything else (including a missing label, which the server defaults
/// to Intro only at write time — at read time a missing label is treated as
/// Intro, matching <c>label || 'Intro'</c> in the server) → see
/// <see cref="MapLabel"/>; truly unknown labels → <see cref="MediaSegmentType.Unknown"/></item>
/// </list>
/// Segments with a non-positive duration or negative start are dropped:
/// Jellyfin clients cannot render them and the server should never emit them.
/// </summary>
public static class SegmentMapper
{
    /// <summary>
    /// Maps one IntroHater label to a Jellyfin segment type.
    /// </summary>
    /// <param name="label">The IntroHater label (may be null).</param>
    /// <returns>The Jellyfin segment type.</returns>
    public static MediaSegmentType MapLabel(string? label)
    {
        if (string.IsNullOrWhiteSpace(label))
        {
            // The server's own read paths default a missing label to Intro.
            return MediaSegmentType.Intro;
        }

        return label.Trim().ToLowerInvariant() switch
        {
            "intro" or "op" or "opening" => MediaSegmentType.Intro,
            "outro" or "credits" or "credit" or "ed" or "ending" or "closing" => MediaSegmentType.Outro,
            "recap" => MediaSegmentType.Recap,
            "preview" => MediaSegmentType.Preview,
            "commercial" => MediaSegmentType.Commercial,
            _ => MediaSegmentType.Unknown,
        };
    }

    /// <summary>
    /// Converts seconds (IntroHater) to ticks (Jellyfin: 1 tick = 100 ns,
    /// <see cref="TimeSpan.TicksPerSecond"/> ticks per second).
    /// </summary>
    /// <param name="seconds">Time in seconds.</param>
    /// <returns>Time in ticks, rounded to the nearest tick.</returns>
    public static long SecondsToTicks(double seconds)
        => (long)Math.Round(seconds * TimeSpan.TicksPerSecond);

    /// <summary>
    /// Maps a list of IntroHater segments for one item to Jellyfin DTOs.
    /// Invalid segments (end &lt;= start, start &lt; 0, non-finite times) are skipped.
    /// </summary>
    /// <param name="itemId">The Jellyfin item id the segments belong to.</param>
    /// <param name="segments">IntroHater segments (may be null).</param>
    /// <returns>Mapped Jellyfin segments, in input order.</returns>
    public static IReadOnlyList<MediaSegmentDto> Map(Guid itemId, IEnumerable<IntroHaterSegment>? segments)
    {
        if (segments is null)
        {
            return Array.Empty<MediaSegmentDto>();
        }

        var result = new List<MediaSegmentDto>();
        foreach (var segment in segments)
        {
            if (!double.IsFinite(segment.Start) || !double.IsFinite(segment.End)
                || segment.Start < 0 || segment.End <= segment.Start)
            {
                continue;
            }

            result.Add(new MediaSegmentDto
            {
                Id = Guid.NewGuid(),
                ItemId = itemId,
                Type = MapLabel(segment.Label),
                StartTicks = SecondsToTicks(segment.Start),
                EndTicks = SecondsToTicks(segment.End),
            });
        }

        return result;
    }
}
