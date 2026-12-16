using System.Text.Json.Serialization;

namespace Jellyfin.Plugin.IntroHater.Core;

/// <summary>
/// One segment exactly as the IntroHater v1 API returns it
/// (<c>GET /api/v1/segments/{videoId}</c> returns a bare JSON array of these;
/// the export/changes endpoints wrap the same shape in a page object).
/// Times are in <b>seconds</b> (floating point; the per-item endpoint rounds
/// to whole seconds server-side, external-source segments may not be).
/// </summary>
public sealed class IntroHaterSegment
{
    /// <summary>Gets or sets the IntroHater video id, e.g. <c>tt0903747:1:1</c>.</summary>
    [JsonPropertyName("videoId")]
    public string? VideoId { get; set; }

    /// <summary>Gets or sets the segment start, in seconds.</summary>
    [JsonPropertyName("start")]
    public double Start { get; set; }

    /// <summary>Gets or sets the segment end, in seconds.</summary>
    [JsonPropertyName("end")]
    public double End { get; set; }

    /// <summary>
    /// Gets or sets the free-form label: <c>Intro</c>, <c>Outro</c>,
    /// <c>Credits</c>, <c>Recap</c>, <c>Preview</c>, <c>OP</c>, <c>ED</c>,
    /// or an arbitrary community label.
    /// </summary>
    [JsonPropertyName("label")]
    public string? Label { get; set; }

    /// <summary>Gets or sets the net community vote count, when present.</summary>
    [JsonPropertyName("votes")]
    public int? Votes { get; set; }

    /// <summary>Gets or sets a value indicating whether the segment is verified, when present.</summary>
    [JsonPropertyName("verified")]
    public bool? Verified { get; set; }

    /// <summary>Gets or sets the source name (<c>community</c>, <c>aniskip</c>, ...), when present.</summary>
    [JsonPropertyName("source")]
    public string? Source { get; set; }

    /// <summary>Gets or sets a value indicating whether the segment applies to every episode of the series.</summary>
    [JsonPropertyName("seriesSkip")]
    public bool? SeriesSkip { get; set; }

    /// <summary>Gets or sets the creation timestamp, when present.</summary>
    [JsonPropertyName("createdAt")]
    public DateTimeOffset? CreatedAt { get; set; }
}

/// <summary>
/// One page of <c>GET /api/v1/segments/export</c> or
/// <c>GET /api/v1/segments/changes</c>.
/// </summary>
public sealed class IntroHaterSegmentPage
{
    /// <summary>Gets or sets when the page was generated (ISO 8601).</summary>
    [JsonPropertyName("generatedAt")]
    public string? GeneratedAt { get; set; }

    /// <summary>Gets or sets the total number of segments in the full result set.</summary>
    [JsonPropertyName("total")]
    public int Total { get; set; }

    /// <summary>Gets or sets the number of segments in this page.</summary>
    [JsonPropertyName("count")]
    public int Count { get; set; }

    /// <summary>Gets or sets the cursor for the next page, or null on the last page.</summary>
    [JsonPropertyName("nextCursor")]
    public int? NextCursor { get; set; }

    /// <summary>Gets or sets the segments in this page.</summary>
    [JsonPropertyName("segments")]
    public List<IntroHaterSegment> Segments { get; set; } = new();
}
