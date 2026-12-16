using Jellyfin.Plugin.IntroHater.Core;
using Xunit;

namespace Jellyfin.Plugin.IntroHater.Tests;

public class SegmentStoreTests
{
    private static IntroHaterSegment Seg(string videoId, double start, double end, string label = "Intro")
        => new() { VideoId = videoId, Start = start, End = end, Label = label };

    [Fact]
    public void MergeFlat_GroupsByVideoId()
    {
        var store = new SegmentStore();
        var touched = store.MergeFlat(new[]
        {
            Seg("tt0903747:1:1", 0, 90),
            Seg("tt0903747:1:1", 2500, 2580, "Credits"),
            Seg("tt0903747:1:2", 5, 95),
            Seg("", 0, 10), // no video id: ignored
        });

        Assert.Equal(2, touched);
        Assert.Equal(2, store.Count);
        Assert.Equal(3, store.SegmentCount);
        Assert.True(store.TryGet("tt0903747:1:1", out var segs));
        Assert.Equal(2, segs.Count);
    }

    [Fact]
    public void MergeFlat_DeduplicatesOnStartEndLabel()
    {
        var store = new SegmentStore();
        store.MergeFlat(new[] { Seg("tt1:1:1", 0, 90) });
        store.MergeFlat(new[] { Seg("tt1:1:1", 0, 90), Seg("tt1:1:1", 100, 120) });

        Assert.True(store.TryGet("tt1:1:1", out var segs));
        Assert.Equal(2, segs.Count);
    }

    [Fact]
    public void Set_StoresNegativeResults()
    {
        var store = new SegmentStore();
        store.Set("tt0903747:9:9", Array.Empty<IntroHaterSegment>());

        // A known miss must be distinguishable from "never fetched".
        Assert.True(store.TryGet("tt0903747:9:9", out var segs));
        Assert.Empty(segs);
        Assert.False(store.TryGet("tt0903747:9:10", out _));
    }

    [Fact]
    public void ReplaceAll_ClearsPreviousContent()
    {
        var store = new SegmentStore();
        store.MergeFlat(new[] { Seg("tt1:1:1", 0, 90) });
        store.ReplaceAll(new[] { Seg("tt2:1:1", 0, 30) });

        Assert.False(store.TryGet("tt1:1:1", out _));
        Assert.True(store.TryGet("tt2:1:1", out _));
    }

    [Fact]
    public async Task SaveAndLoad_RoundTrips()
    {
        var path = Path.Combine(Path.GetTempPath(), $"introhater-store-{Guid.NewGuid():N}.json");
        try
        {
            var store = new SegmentStore();
            store.MergeFlat(new[]
            {
                Seg("tt0903747:1:1", 0, 92.5),
                Seg("tt0133093", 10, 40, "Intro"),
            });
            await store.SaveAsync(path);

            var loaded = await SegmentStore.LoadAsync(path);
            Assert.Equal(2, loaded.Count);
            Assert.True(loaded.TryGet("tt0903747:1:1", out var segs));
            Assert.Equal(92.5, segs[0].End);
        }
        finally
        {
            if (File.Exists(path))
            {
                File.Delete(path);
            }
        }
    }

    [Fact]
    public async Task Load_MissingFile_ReturnsEmptyStore()
    {
        var loaded = await SegmentStore.LoadAsync(Path.Combine(Path.GetTempPath(), $"nope-{Guid.NewGuid():N}.json"));
        Assert.Equal(0, loaded.Count);
    }
}
