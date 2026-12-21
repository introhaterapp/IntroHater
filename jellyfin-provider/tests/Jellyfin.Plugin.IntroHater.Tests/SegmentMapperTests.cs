using Jellyfin.Data.Enums;
using Jellyfin.Plugin.IntroHater.Core;
using Xunit;

namespace Jellyfin.Plugin.IntroHater.Tests;

public class SegmentMapperTests
{
    [Theory]
    [InlineData("Intro", MediaSegmentType.Intro)]
    [InlineData("intro", MediaSegmentType.Intro)]
    [InlineData("OP", MediaSegmentType.Intro)]
    [InlineData("Opening", MediaSegmentType.Intro)]
    [InlineData("Outro", MediaSegmentType.Outro)]
    [InlineData("Credits", MediaSegmentType.Outro)]
    [InlineData("ED", MediaSegmentType.Outro)]
    [InlineData("Ending", MediaSegmentType.Outro)]
    [InlineData("Recap", MediaSegmentType.Recap)]
    [InlineData("Preview", MediaSegmentType.Preview)]
    [InlineData("Commercial", MediaSegmentType.Commercial)]
    [InlineData("Filler", MediaSegmentType.Unknown)]
    [InlineData(null, MediaSegmentType.Intro)] // server defaults missing label to Intro
    [InlineData("", MediaSegmentType.Intro)]
    public void MapLabel_MapsKnownLabels(string? label, MediaSegmentType expected)
    {
        Assert.Equal(expected, SegmentMapper.MapLabel(label));
    }

    [Fact]
    public void SecondsToTicks_UsesTimeSpanTicks()
    {
        Assert.Equal(0, SegmentMapper.SecondsToTicks(0));
        Assert.Equal(TimeSpan.TicksPerSecond, SegmentMapper.SecondsToTicks(1));
        Assert.Equal(925_000_000, SegmentMapper.SecondsToTicks(92.5));
    }

    [Fact]
    public void Map_ConvertsSecondsToTicksAndSetsIds()
    {
        var itemId = Guid.NewGuid();
        var mapped = SegmentMapper.Map(itemId, new[]
        {
            new IntroHaterSegment { VideoId = "tt0903747:1:1", Start = 0, End = 92.5, Label = "Intro" },
            new IntroHaterSegment { VideoId = "tt0903747:1:1", Start = 2500, End = 2580, Label = "Credits" },
        });

        Assert.Equal(2, mapped.Count);
        Assert.Equal(MediaSegmentType.Intro, mapped[0].Type);
        Assert.Equal(0, mapped[0].StartTicks);
        Assert.Equal(925_000_000, mapped[0].EndTicks);
        Assert.Equal(MediaSegmentType.Outro, mapped[1].Type);
        Assert.All(mapped, m =>
        {
            Assert.Equal(itemId, m.ItemId);
            Assert.NotEqual(Guid.Empty, m.Id);
        });
        Assert.NotEqual(mapped[0].Id, mapped[1].Id);
    }

    [Fact]
    public void Map_DropsInvalidSegments()
    {
        var mapped = SegmentMapper.Map(Guid.NewGuid(), new[]
        {
            new IntroHaterSegment { Start = 10, End = 10, Label = "Intro" },   // zero length
            new IntroHaterSegment { Start = 20, End = 10, Label = "Intro" },   // end before start
            new IntroHaterSegment { Start = -5, End = 10, Label = "Intro" },   // negative start
            new IntroHaterSegment { Start = double.NaN, End = 10, Label = "Intro" },
            new IntroHaterSegment { Start = 0, End = double.PositiveInfinity, Label = "Intro" },
            new IntroHaterSegment { Start = 1, End = 2, Label = "Intro" },     // the only valid one
        });

        Assert.Single(mapped);
        Assert.Equal(TimeSpan.TicksPerSecond, mapped[0].StartTicks);
    }

    [Fact]
    public void Map_NullOrEmpty_ReturnsEmpty()
    {
        Assert.Empty(SegmentMapper.Map(Guid.NewGuid(), null));
        Assert.Empty(SegmentMapper.Map(Guid.NewGuid(), Array.Empty<IntroHaterSegment>()));
    }
}
