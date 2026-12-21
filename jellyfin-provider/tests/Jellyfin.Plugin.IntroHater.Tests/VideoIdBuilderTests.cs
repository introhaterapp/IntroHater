using Jellyfin.Plugin.IntroHater.Core;
using Xunit;

namespace Jellyfin.Plugin.IntroHater.Tests;

public class VideoIdBuilderTests
{
    [Fact]
    public void Episode_BuildsSeriesSeasonEpisodeId()
    {
        Assert.Equal("tt0903747:1:1", VideoIdBuilder.ForEpisode("tt0903747", 1, 1));
        Assert.Equal("tt0903747:5:14", VideoIdBuilder.ForEpisode("tt0903747", 5, 14));
    }

    [Fact]
    public void Episode_SpecialsSeasonZeroIsValid()
    {
        Assert.Equal("tt0903747:0:3", VideoIdBuilder.ForEpisode("tt0903747", 0, 3));
    }

    [Theory]
    [InlineData(null, 1, 1)]
    [InlineData("", 1, 1)]
    [InlineData("not-an-imdb-id", 1, 1)]
    [InlineData("tt0903747", null, 1)]
    [InlineData("tt0903747", 1, null)]
    [InlineData("tt0903747", -1, 1)]
    [InlineData("tt0903747", 1, 0)]
    public void Episode_MissingOrInvalidParts_ReturnsNull(string? imdb, int? season, int? episode)
    {
        Assert.Null(VideoIdBuilder.ForEpisode(imdb, season, episode));
    }

    [Fact]
    public void Movie_UsesBareImdbId()
    {
        Assert.Equal("tt0133093", VideoIdBuilder.ForMovie("tt0133093"));
        Assert.Equal("tt0133093", VideoIdBuilder.ForMovie("  tt0133093  "));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("nm0000206")] // person id, not a title id shape we accept for lookup
    [InlineData("tt")]
    [InlineData("tt123abc")]
    public void Movie_InvalidId_ReturnsNull(string? imdb)
    {
        // "nm0000206" fails the tt-prefix check; the rest fail shape checks.
        Assert.Null(VideoIdBuilder.ForMovie(imdb));
    }

    [Theory]
    [InlineData("tt0903747", true)]
    [InlineData("TT0903747", true)]
    [InlineData("tt1", true)]
    [InlineData("t0903747", false)]
    [InlineData("tt0903747x", false)]
    [InlineData(null, false)]
    public void IsImdbId_ChecksShape(string? value, bool expected)
    {
        Assert.Equal(expected, VideoIdBuilder.IsImdbId(value));
    }
}
