using Jellyfin.Plugin.IntroHater.Api;
using MediaBrowser.Model.Plugins;

namespace Jellyfin.Plugin.IntroHater.Configuration;

/// <summary>
/// Plugin configuration, edited from Dashboard → Plugins → IntroHater.
/// </summary>
public class PluginConfiguration : BasePluginConfiguration
{
    /// <summary>
    /// Gets or sets the IntroHater server base URL.
    /// </summary>
    public string IntroHaterBaseUrl { get; set; } = "https://introhater.com";

    /// <summary>
    /// Gets or sets the IntroHater API key (needs the <c>read:segments</c>
    /// permission). Defaults to the server's built-in public read-only client
    /// key; replace it with a personal key from introhater.com for a private
    /// rate-limit budget.
    /// </summary>
    public string ApiKey { get; set; } = IntroHaterClient.DefaultPublicApiKey;

    /// <summary>
    /// Gets or sets a value indicating whether the provider may fall back to a
    /// live per-item API lookup when the local cache (filled by the sync
    /// task) has no entry. When false, only synced data is served.
    /// </summary>
    public bool EnableLiveLookup { get; set; } = true;

    /// <summary>
    /// Gets or sets the anonymous install token (Analytics Addition 3):
    /// a random 128-bit ID rendered as 32 lowercase hex chars, generated
    /// once by <see cref="Core.InstallToken.EnsureToken"/> and persisted
    /// here. It rides on playback-report events so IntroHater can count
    /// installs and active installs per client. It is not an account, a
    /// credential, or a user identifier, and users never need to see or
    /// edit it.
    /// </summary>
    public string InstallToken { get; set; } = string.Empty;
}
