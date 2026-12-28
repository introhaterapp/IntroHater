# IntroHater for Jellyfin (Media Segments provider plugin)

> **Repository home:** this plugin lives in the main IntroHater repository,
> in the [`jellyfin-provider/`](https://github.com/introhaterapp/IntroHater/tree/main/jellyfin-provider)
> folder of [introhaterapp/IntroHater](https://github.com/introhaterapp/IntroHater).
> (It was briefly published as a standalone repo; that repo is archived and
> points here.) All paths below are relative to this folder.

A Jellyfin plugin that supplies **media segments from the
[IntroHater](https://introhater.com) community database** — 160k+ crowdsourced
intro/outro segments keyed by IMDb id — instead of computing them locally by
audio fingerprinting (the approach of the Intro Skipper plugin).

It implements Jellyfin's first-class **Media Segments API** provider
interface (`IMediaSegmentProvider`, server ≥ 10.10). Jellyfin stores the
segments the provider returns, and clients (web, Android TV, …) render their
**native Skip button** — the plugin never touches playback or the UI.

## Requirements

- Jellyfin server **≥ 10.10**. Two build lines are published from the
  same sources, and the plugin repository manifest serves the right one
  per server version:
  - **1.0.2.0** for Jellyfin **10.10 / 10.11** (compiled against 10.10.7;
    .NET 8 runtime, `net8.0` plugin assembly)
  - **1.0.3.0** for Jellyfin **12.x** (compiled against **12.4.0**;
    .NET 10 runtime, `net10.0` plugin assembly). A 10.x-compiled build
    cannot load on 12.x: Jellyfin 12 reorganised the plugin API
    (`IMediaSegmentProvider` moved to `MediaBrowser.Controller.MediaSegments`
    and gained `CleanupExtractedData`; `MediaSegmentType` moved to
    `Jellyfin.Database.Implementations.Enums`), so the old assembly fails
    with a `ReflectionTypeLoadException` at startup.
- Items must carry **IMDb provider ids** (episodes: the *series* must have
  one) and, for episodes, season/episode numbers — i.e. metadata from any
  standard provider (TheMovieDb, TheTVDB, …) is enough
- Network access from the Jellyfin server to the IntroHater API
  (default `https://introhater.com`), unless you rely solely on a synced
  local copy (see below)

## How it works

For each item Jellyfin asks the provider about:

1. **Video id construction**
   - Episode → `{seriesImdbId}:{season}:{episode}` (e.g. `tt0903747:1:1`).
     IntroHater keys episodes by the **series** IMDb id, so the plugin reads
     the IMDb id from the item's Series, plus `ParentIndexNumber` (season,
     0 = specials works) and `IndexNumber` (episode).
   - Movie → the bare IMDb id (e.g. `tt0133093`).
   - Items without the needed ids/numbers are skipped silently.
2. **Lookup** — the local cache is consulted first (see *Sync* below). On a
   miss, one live call: `GET {baseUrl}/api/v1/segments/{videoId}` with the
   API key in the **`X-API-Key`** header (the endpoint returns a bare JSON
   array). Results — including “no segments” — are cached in memory for the
   life of the server process, because the per-item endpoint is
   rate-limited server-side (100 req / 15 min per key).
3. **Mapping** — IntroHater times are **seconds**; Jellyfin wants **ticks**
   (`seconds × 10,000,000`). Labels map onto Jellyfin's fixed
   `MediaSegmentType` enum:

   | IntroHater label | Jellyfin type |
   |---|---|
   | `Intro`, `OP`, `Opening` | `Intro` |
   | `Outro`, `Credits`, `ED`, `Ending`, `Closing` | `Outro` |
   | `Recap` | `Recap` |
   | `Preview` | `Preview` |
   | `Commercial` | `Commercial` |
   | *(missing)* | `Intro` (the server's own default) |
   | anything else | `Unknown` |

   Segments with `end ≤ start`, a negative start, or non-finite times are
   dropped.

**Failure behavior:** the provider never throws. Any HTTP error, bad JSON,
missing metadata or misconfiguration is logged and turned into an empty
segment list, so an IntroHater outage cannot break a library scan.

### Optional: local sync (bulk export + delta)

The **“Sync IntroHater segments”** scheduled task (Dashboard → Scheduled
Tasks, category *IntroHater*, daily 03:00 by default) mirrors the database
locally using the server's sync endpoints:

- first run: full download via `GET /api/v1/segments/export`
  (cursor-paginated);
- later runs: `GET /api/v1/segments/changes?since={lastSync}` deltas,
  merged into the cache.

The cache persists as `introhater-segments.json` (+ an
`introhater-lastsync.txt` watermark) in the plugin's data folder, and the
provider loads it at first use. With sync in place, most lookups need no
HTTP at all. The task is **optional** — without it, the provider simply uses
live lookups. Known server limitation: segments have no per-segment
`updatedAt`, so edits to old segments do not appear in the delta feed;
delete the two cache files to force a fresh full export.

## Install

### From the IntroHater plugin repository (recommended)

The plugin is published through a standard Jellyfin plugin repository, so
it installs and updates from the Dashboard like any other plugin:

1. **Add the repository.** Dashboard → Plugins → **Repositories** → add:
   - Name: `IntroHater`
   - Repository URL: `https://introhater.com/jellyfin-repo.json`
2. **Install from the Catalog.** Dashboard → Plugins → **Catalog** → find
   **IntroHater** → Install, then **restart Jellyfin**.
3. **Turn it on for your libraries.** Dashboard → Libraries → (each
   library) → **Media Segment Providers** → enable **IntroHater**
   (providers are opt-in per library). Then run the **Media Segment Scan**
   scheduled task (or wait for the next library refresh), and play an
   episode in a client that supports media segments.

The plugin works out of the box with a built-in public read-only API key.
For your own rate-limit budget, create a personal key in the
[API console](https://introhater.com/api-keys.html) and paste it into
Dashboard → Plugins → **IntroHater** (see *Configuration* below).

Releasing (including the standing rule to add a build for every new
Jellyfin server line as it ships) follows
[RELEASE-CHECKLIST.md](RELEASE-CHECKLIST.md).

Releases are versioned on the main repository's
[Releases page](https://github.com/introhaterapp/IntroHater/releases)
(tag `jellyfin-provider-v<version>`); the repository manifest above always
points at the latest published build.

### From a build (manual)

```bash
dotnet build -c Release
# output (10.x build): src/Jellyfin.Plugin.IntroHater/bin/Release/net8.0/Jellyfin.Plugin.IntroHater.dll
dotnet build src/Jellyfin.Plugin.IntroHater.12 -c Release
# output (12.x build): src/Jellyfin.Plugin.IntroHater.12/bin/Release/net10.0/Jellyfin.Plugin.IntroHater.dll
```

Copy `Jellyfin.Plugin.IntroHater.dll` into a folder under your Jellyfin
**plugins** directory (e.g. `<config>/plugins/IntroHater_1.0.0.0/`),
restart Jellyfin, then steps 1 and 3 above (set the API key if you want
your own, and enable the provider per library).

## Configuration

Dashboard → Plugins → IntroHater:

| Setting | Default | Notes |
|---|---|---|
| IntroHater base URL | `https://introhater.com` | Change only for a self-hosted IntroHater server. |
| API key | IntroHater's public client key | Sent as `X-API-Key`; needs the `read:segments` permission. The pre-filled value is the server's built-in public read-only key (the same one the mpv client ships with). For your own rate-limit budget, create a personal key in the API console at introhater.com and paste it here. |
| Live per-item lookup | on | Off = serve only what the sync task has mirrored locally. |

## Development

Run from this folder (`jellyfin-provider/` in the main IntroHater repo):

```bash
dotnet build -c Release   # plugin, 0 errors expected
dotnet test  -c Release   # unit tests (pure logic: video-id construction,
                          # label/tick mapping, API response parsing with a
                          # stub HTTP handler, cache merge/persistence)
```

Layout:

```
src/Jellyfin.Plugin.IntroHater.12/
  Jellyfin.Plugin.IntroHater.12.csproj
                                the Jellyfin 12.4 build (net10.0, Jellyfin
                                12.4.0 packages); compiles the same sources
                                as the project below, version-specific API
                                surface isolated behind #if NET10_0
src/Jellyfin.Plugin.IntroHater/
  Plugin.cs                     entry point (BasePlugin<PluginConfiguration>, config page)
  PluginServiceRegistrator.cs   DI: provider + sync task + named HttpClient
  Configuration/                PluginConfiguration + configPage.html
  Providers/                    IntroHaterMediaSegmentProvider (IMediaSegmentProvider)
  Api/                          IntroHaterClient (X-API-Key, per-item/export/changes)
  Core/                         VideoIdBuilder, SegmentMapper, SegmentStore, DTOs
  ScheduledTasks/               SyncSegmentsTask (export/delta mirror)
tests/Jellyfin.Plugin.IntroHater.Tests/   xUnit tests for Core + Api
```

### Jellyfin API surface used (10.10.7)

- `MediaBrowser.Controller.IMediaSegmentProvider`
  (`Task<IReadOnlyList<MediaSegmentDto>> GetMediaSegments(MediaSegmentGenerationRequest, CancellationToken)`,
  `ValueTask<bool> Supports(BaseItem)`, `string Name`) — note: in 10.10 the
  interface lives in the `MediaBrowser.Controller` namespace and the request
  record (`MediaBrowser.Model.MediaSegmentGenerationRequest`) carries only
  `ItemId`.
- `MediaBrowser.Model.MediaSegments.MediaSegmentDto`
  (`Id`, `ItemId`, `Type`, `StartTicks`, `EndTicks`) with
  `Jellyfin.Data.Enums.MediaSegmentType`
  (`Unknown=0, Commercial=1, Preview=2, Recap=3, Outro=4, Intro=5`).
- Items: `MediaBrowser.Controller.Entities.TV.Episode`
  (`ParentIndexNumber`, `IndexNumber`, `SeriesId`, `Series.ProviderIds`) and
  `…Entities.Movies.Movie` (`ProviderIds["Imdb"]`), resolved via
  `ILibraryManager.GetItemById(Guid)`.
- Plugin plumbing: `BasePlugin<PluginConfiguration>`, `IHasWebPages`,
  `IPluginServiceRegistrator`, `IScheduledTask`
  (`MediaBrowser.Model.Tasks`).
- NuGet: `Jellyfin.Common` / `Jellyfin.Controller` / `Jellyfin.Model`
  **10.10.7**.

## Known limitations

- **Episodes without a series IMDb id get nothing.** Some libraries store an
  IMDb id only on episodes; IntroHater does not key by episode IMDb id, so
  those items are skipped (the provider deliberately does not guess).
- **Specials / multi-episode files:** season 0 works; a file containing
  several episodes is keyed by its first episode number only.
- **One lookup per item per server lifetime** (plus sync): if a segment is
  submitted to IntroHater after your server cached a miss, restart Jellyfin
  or rely on the sync task's delta feed to pick it up.
- Segment *quality* is the community database's: IntroHater returns the
  winning merged segment per label; votes/verification are not re-weighted
  by the plugin.
- Anime keyed by Kitsu ids in IntroHater is not reachable from Jellyfin
  items (no Kitsu provider id in Jellyfin), IMDb-keyed anime works.

## Verification level (honest)

- ✅ Compiles clean against the real Jellyfin 10.10.7 assemblies
  (`dotnet build -c Release`: 0 errors, 0 warnings).
- ✅ Unit tests cover video-id construction, label→type mapping, tick
  conversion, API response parsing (per-item array, export pagination,
  changes), and cache merge/persistence — **52/52 passing**. (In the
  sandbox this was built in, the vstest testhost handshake itself hangs,
  so the suite was executed with the official xUnit console runner
  (2.9.2) against the `dotnet test`-built test assembly; on a normal dev
  machine plain `dotnet test` works.)
- ✅ IntroHater request/response shapes verified against the server source
  (`src/routes/v1.js`, `src/middleware/apiAuth.js`, swagger config).
- ✅ **Loaded inside a live Jellyfin 10.10.7 server** (Docker,
  2026-12-15): the server logged `Loaded assembly
  Jellyfin.Plugin.IntroHater, Version=1.0.0.0` and `Loaded plugin:
  IntroHater 1.0.0.0` with no errors, and the "Sync IntroHater segments"
  scheduled task registered its daily 03:00 trigger — so plugin
  discovery, service registration, and the scheduled task are verified
  end-to-end.
- ✅ **Verified end-to-end with a real library item** (2026-12-15): a
  full local stack — Jellyfin 10.10.7 with the plugin, plus a local
  IntroHater server backed by its own MongoDB, seeded with a test API
  key (`read:segments`) and one real segment (Breaking Bad S1E1, Intro
  228–246 s). A synthetic 300-second MKV identified by NFO as that
  episode (series IMDb `tt0903747`) was scanned; the Media Segment Scan
  task called the provider, the provider looked the segment up against
  the local IntroHater instance (the call is in that server's API-usage
  log), and Jellyfin's Media Segments API for the item returned exactly
  one segment — Type `Intro`, StartTicks 2,280,000,000, EndTicks
  2,460,000,000 — the seeded times to the tick. The sync task was then
  run once and completed a full export against the local instance,
  persisting the segment cache and watermark.
- ✅ **Verified as users install it** (2026-12-15): in a fresh Jellyfin
  10.10.7 container, adding only the repository URL
  (`https://introhater.com/jellyfin-repo.json`) made IntroHater 1.0.0.0
  appear in the plugin Catalog; installing from the Catalog and
  restarting left the plugin **Active**, and the same library/segment
  pass above returned the same segment through the catalog-installed
  copy.
- ✅ **Jellyfin 12.4 build (1.0.3.0, 2026-12-28)**: compiles clean
  against the real Jellyfin 12.4.0 assemblies (0 errors, 0 warnings),
  unit tests 65/65, and a reflection load test against the 12.4.0
  assemblies passes: `GetTypes()` (the exact call that threw for
  1.0.2.0) returns all 33 types, the provider resolves against
  `MediaBrowser.Controller.MediaSegments.IMediaSegmentProvider`
  (12.4.0.0) and implements the new `CleanupExtractedData` member.
  The same harness run against the shipped 1.0.2.0 DLL reproduces the
  reported failure verbatim (`TypeLoadException: Could not load type
  'MediaBrowser.Controller.IMediaSegmentProvider' from assembly
  'MediaBrowser.Controller, Version=12.4.0.0'`), and the merged 10.x
  build still loads clean against the 10.10.7 assemblies.
- ❌ **Not yet load-tested inside a live Jellyfin 12.4 server** — the
  12.4 verification above is at the assembly/reflection level (plus the
  10.10.7 live-server verification of the same code from 2026-12-15).
- ❌ **Not visually verified** — the Dashboard config page rendering and
  the on-screen Skip button in a client app. Configuration in the tests
  above was set through the same plugin-configuration API the config
  page saves to, and segment presence was verified at the Media
  Segments API — the exact data Jellyfin clients render the Skip button
  from — but nobody has watched the button appear on a screen yet.
