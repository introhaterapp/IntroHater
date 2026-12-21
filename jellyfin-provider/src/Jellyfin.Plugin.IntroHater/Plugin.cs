using System.Globalization;
using Jellyfin.Plugin.IntroHater.Configuration;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;

namespace Jellyfin.Plugin.IntroHater;

/// <summary>
/// IntroHater plugin entry point. Registers (via
/// <see cref="PluginServiceRegistrator"/>) an
/// <c>IMediaSegmentProvider</c> that supplies segments from the IntroHater
/// community database, so Jellyfin clients render their native Skip button.
/// </summary>
public class Plugin : BasePlugin<PluginConfiguration>, IHasWebPages
{
    /// <summary>
    /// Initializes a new instance of the <see cref="Plugin"/> class.
    /// </summary>
    /// <param name="applicationPaths">Instance of the <see cref="IApplicationPaths"/> interface.</param>
    /// <param name="xmlSerializer">Instance of the <see cref="IXmlSerializer"/> interface.</param>
    public Plugin(IApplicationPaths applicationPaths, IXmlSerializer xmlSerializer)
        : base(applicationPaths, xmlSerializer)
    {
        Instance = this;
    }

    /// <summary>
    /// Gets the current plugin instance (set at server startup).
    /// </summary>
    public static Plugin? Instance { get; private set; }

    /// <inheritdoc />
    public override string Name => "IntroHater";

    /// <inheritdoc />
    public override string Description =>
        "Supplies intro/outro/recap/preview media segments from the IntroHater community database (introhater.com).";

    /// <inheritdoc />
    public override Guid Id => Guid.Parse("7282a021-47b7-4d7e-a32e-93b6efcf85cc");

    /// <summary>
    /// Gets the path of the persisted local segment cache written by the sync task.
    /// </summary>
    public string SegmentCachePath => Path.Combine(DataFolderPath, "introhater-segments.json");

    /// <summary>
    /// Gets the path of the file holding the last successful sync time (UTC, round-trip format).
    /// </summary>
    public string SyncStatePath => Path.Combine(DataFolderPath, "introhater-lastsync.txt");

    /// <inheritdoc />
    public IEnumerable<PluginPageInfo> GetPages()
    {
        return new[]
        {
            new PluginPageInfo
            {
                Name = Name,
                EmbeddedResourcePath = string.Format(
                    CultureInfo.InvariantCulture,
                    "{0}.Configuration.configPage.html",
                    GetType().Namespace),
            },
        };
    }
}
