using System.Security.Cryptography;

namespace Jellyfin.Plugin.IntroHater.Core;

/// <summary>
/// The anonymous install token (Analytics Addition 3). One random
/// 128-bit ID per plugin install, generated on first use and
/// persisted in the plugin configuration, then included in the
/// playback-report events (<see cref="Api.IntroHaterClient.ReportPlayAsync"/>)
/// so the IntroHater server can count real installs and weekly-active
/// installs per client — the one number request counting cannot give.
///
/// The token is deliberately boring: pure randomness, never derived
/// from a user, device, server or library property, never shown in
/// the UI, and useless as a credential (the events endpoint is
/// public-write by design and the token grants nothing).
/// </summary>
public static class InstallToken
{
    private static readonly object Gate = new();
    private static string? _cached;

    /// <summary>
    /// True when <paramref name="token"/> has the install-token shape:
    /// exactly 32 lowercase hex chars (128 bits).
    /// </summary>
    /// <param name="token">Candidate token.</param>
    /// <returns>Whether the token is well-formed.</returns>
    public static bool IsValid(string? token)
    {
        if (token is not { Length: 32 })
        {
            return false;
        }

        foreach (var c in token)
        {
            if (c is not ((>= '0' and <= '9') or (>= 'a' and <= 'f')))
            {
                return false;
            }
        }

        return true;
    }

    /// <summary>Generates a fresh install token.</summary>
    /// <returns>A new 32-char lowercase hex token.</returns>
    public static string Generate()
    {
        var bytes = RandomNumberGenerator.GetBytes(16);
        return Convert.ToHexString(bytes).ToLowerInvariant();
    }

    /// <summary>
    /// Returns this install's token: the persisted one when it exists,
    /// otherwise a freshly generated one that is persisted to the
    /// plugin configuration before returning. A persistence failure is
    /// not fatal — the token is cached for the life of the process and
    /// simply regenerated on a later start. When the plugin instance
    /// is unavailable (unit tests), an ephemeral token is returned.
    /// </summary>
    /// <returns>The install token for this plugin install.</returns>
    public static string EnsureToken()
    {
        if (_cached is not null)
        {
            return _cached;
        }

        lock (Gate)
        {
            if (_cached is not null)
            {
                return _cached;
            }

            var plugin = Plugin.Instance;
            var config = plugin?.Configuration;
            if (config is not null && IsValid(config.InstallToken))
            {
                _cached = config.InstallToken;
                return _cached;
            }

            var token = Generate();
            if (plugin is not null && config is not null)
            {
                try
                {
                    config.InstallToken = token;
                    plugin.UpdateConfiguration(config);
                }
                catch
                {
                    // Best effort: the in-process cache below keeps the
                    // token stable for this run even if the save failed.
                }
            }

            _cached = token;
            return token;
        }
    }
}
