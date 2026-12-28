# Jellyfin plugin release checklist

The plugin is published **per Jellyfin server line**: every supported
Jellyfin line gets its own build, compiled against that line's
assemblies, and its own entry in the repository manifest
(`docs/jellyfin-repo.json`, served as
`https://introhater.com/jellyfin-repo.json`) with that line's
`targetAbi`. Jellyfin servers only install manifest versions whose
`targetAbi` they satisfy, so each line's users are served the newest
build made for them.

Current lines:

| Plugin version | Jellyfin line | Project | Target framework | Packages | targetAbi |
|---|---|---|---|---|---|
| 1.0.3.0 | 12.x (12.4) | `src/Jellyfin.Plugin.IntroHater.12` | net10.0 | Jellyfin.* 12.4.0 | 12.4.0.0 |
| 1.0.2.0 | 10.10 / 10.11 | `src/Jellyfin.Plugin.IntroHater` | net8.0 | Jellyfin.* 10.10.7 | 10.10.7.0 |

## Standing rule: cover new Jellyfin lines as they ship

**When Jellyfin releases a new server line, coverage for it is part of
the release, not a follow-up.** A plugin compiled against an older line
can fail to load on a newer server (Jellyfin 12 reorganised the plugin
API and 1.0.2.0 died at startup with a `ReflectionTypeLoadException`;
see issue #29). Nobody notices until a user reports a dead plugin, so
do not wait for that report:

1. Watch Jellyfin's releases (jellyfin.org / the Jellyfin GitHub
   releases / new `Jellyfin.Controller` versions on NuGet). A new
   major or minor server line means a new build line here.
2. Add a sibling project for the new line (copy the `.12` project:
   same shared sources, new target framework + package versions),
   isolate any API differences behind `#if` blocks in the shared
   sources, and never fork the sources per line.
3. Run the full publish steps below for the new line and add its entry
   to the manifest. Keep the older lines' entries in place; removing
   one strands every server still on that line.

## Publish steps (per line)

1. Bump the version in that line's `.csproj`
   (`AssemblyVersion`/`FileVersion`/`Version`) and in `build.yaml`
   when the release is the latest line.
2. Build clean and test:
   `dotnet build -c Release` for every line's project (0 errors,
   0 warnings), then the unit tests
   (`dotnet test -c Release`, or the xUnit console runner where the
   vstest host cannot run).
3. Reflection load check: load the built DLL in a harness whose
   resolver points at that line's real Jellyfin assemblies and call
   `Assembly.GetTypes()` — the call that throws when a build is
   mismatched to its server line. It must return every type, and the
   segment provider must resolve against that line's
   `IMediaSegmentProvider`. (Sanity: the previous line's DLL should
   fail this check against the new line's assemblies; if it passes,
   the new line may not need its own build after all.)
4. Package the zip the way the manifest expects:
   `Jellyfin.Plugin.IntroHater.dll` + `meta.json` (jprm format:
   version, `targetAbi` for the line, cumulative changelog, fresh
   timestamp) in `introhater_<version>.zip`.
5. Add the manifest entry at the top of `versions` in
   `docs/jellyfin-repo.json`: version, changelog, the line's
   `targetAbi`, `sourceUrl`
   (`https://introhater.com/downloads/introhater_<version>.zip`),
   `checksum` = MD5 of the zip, timestamp.
6. Ship the files: commit the source + manifest changes, tag
   `jellyfin-provider-v<version>`, create the GitHub release with the
   zip attached, and deploy `docs/jellyfin-repo.json` +
   `docs/downloads/introhater_<version>.zip` to the site with the
   normal production deploy. Verify the live manifest lists the new
   version and the live zip's MD5 matches the manifest checksum.
