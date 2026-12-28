using Jellyfin.Plugin.IntroHater.Core;
using Jellyfin.Plugin.IntroHater.Playback;
using Jellyfin.Plugin.IntroHater.Providers;
using Jellyfin.Plugin.IntroHater.ScheduledTasks;
using MediaBrowser.Controller;
#if NET10_0
using MediaBrowser.Controller.MediaSegments;
#endif
using MediaBrowser.Controller.Plugins;
using MediaBrowser.Model.Tasks;
using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Plugin.IntroHater;

/// <summary>
/// Registers the IntroHater media segment provider with Jellyfin's DI
/// container. Jellyfin discovers <see cref="IMediaSegmentProvider"/>
/// singletons from DI and offers them per-library under
/// Dashboard → Libraries → Media Segment Providers.
/// </summary>
public class PluginServiceRegistrator : IPluginServiceRegistrator
{
    /// <inheritdoc />
    public void RegisterServices(IServiceCollection serviceCollection, IServerApplicationHost applicationHost)
    {
        serviceCollection.AddHttpClient(IntroHaterMediaSegmentProvider.HttpClientName, client =>
        {
            client.Timeout = TimeSpan.FromSeconds(15);
            client.DefaultRequestHeaders.UserAgent.ParseAdd("Jellyfin.Plugin.IntroHater/1.0.0");
        });
        serviceCollection.AddSingleton<SegmentStore>();
        serviceCollection.AddSingleton<IMediaSegmentProvider, IntroHaterMediaSegmentProvider>();
        serviceCollection.AddSingleton<IScheduledTask, SyncSegmentsTask>();
        serviceCollection.AddHostedService<PlaybackReporter>();
    }
}
