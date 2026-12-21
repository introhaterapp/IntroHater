namespace Jellyfin.Plugin.IntroHater.Core;

/// <summary>
/// Builds IntroHater video ids from Jellyfin item metadata.
///
/// IntroHater keys episodes by the <b>series</b> IMDb id plus season/episode:
/// <c>{seriesImdbId}:{season}:{episode}</c> (e.g. <c>tt0903747:1:1</c>).
/// Movies (and any non-episode item) use the bare IMDb id: <c>tt0133093</c>.
/// This matches the server's <c>GET /api/v1/segments/{videoId}</c> semantics:
/// a three-part id looks up one episode (and merges in any series-wide
/// <c>seriesSkip</c> segments stored under the bare series id), while a bare
/// id is a series/movie-level request.
/// </summary>
public static class VideoIdBuilder
{
    /// <summary>
    /// Builds the video id for a TV episode.
    /// </summary>
    /// <param name="seriesImdbId">The IMDb id of the <b>series</b> (not the episode's own IMDb id).</param>
    /// <param name="seasonNumber">Season number (Jellyfin <c>ParentIndexNumber</c>); 0 (specials) is valid.</param>
    /// <param name="episodeNumber">Episode number (Jellyfin <c>IndexNumber</c>).</param>
    /// <returns>The video id, or null when any component is missing/invalid.</returns>
    public static string? ForEpisode(string? seriesImdbId, int? seasonNumber, int? episodeNumber)
    {
        if (!IsImdbId(seriesImdbId) || seasonNumber is null or < 0 || episodeNumber is null or < 1)
        {
            return null;
        }

        return $"{seriesImdbId!.Trim()}:{seasonNumber.Value}:{episodeNumber.Value}";
    }

    /// <summary>
    /// Builds the video id for a movie (or any item keyed by its own IMDb id).
    /// </summary>
    /// <param name="imdbId">The item's IMDb id.</param>
    /// <returns>The bare IMDb id, or null when missing/invalid.</returns>
    public static string? ForMovie(string? imdbId)
    {
        return IsImdbId(imdbId) ? imdbId!.Trim() : null;
    }

    /// <summary>
    /// Checks whether a string looks like an IMDb title id (<c>tt</c> + digits).
    /// </summary>
    /// <param name="value">Candidate value from a provider-id dictionary.</param>
    /// <returns>True when the value is a plausible IMDb id.</returns>
    public static bool IsImdbId(string? value)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return false;
        }

        var v = value.Trim();
        if (v.Length < 3 || !v.StartsWith("tt", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        for (var i = 2; i < v.Length; i++)
        {
            if (v[i] < '0' || v[i] > '9')
            {
                return false;
            }
        }

        return true;
    }
}
