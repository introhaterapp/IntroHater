using Jellyfin.Plugin.IntroHater.Core;
using Xunit;

namespace Jellyfin.Plugin.IntroHater.Tests;

public class InstallTokenTests
{
    [Fact]
    public void Generate_ReturnsWellFormedTokens()
    {
        var a = InstallToken.Generate();
        var b = InstallToken.Generate();
        Assert.True(InstallToken.IsValid(a));
        Assert.True(InstallToken.IsValid(b));
        Assert.NotEqual(a, b);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("0123456789abcdef0123456789abcde")] // 31 chars
    [InlineData("0123456789abcdef0123456789abcdef0")] // 33 chars
    [InlineData("0123456789ABCDEF0123456789ABCDEF")] // uppercase
    [InlineData("0123456789abcdef0123456789abcdeg")] // non-hex
    public void IsValid_RejectsMalformedTokens(string? token)
    {
        Assert.False(InstallToken.IsValid(token));
    }
}
