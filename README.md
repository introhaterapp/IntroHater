<div align="center">
  <img alt="IntroHater logo" src="docs/icon.svg" width="96" height="96">
  <h1>IntroHater</h1>
  <p>A community database of intro, recap, and credits timings for TV and movies, and the software that skips them.</p>
  <p><a href="https://introhater.com">introhater.com</a> · <a href="https://introhater.com/configure.html">Install</a> · <a href="https://introhater.com/api-docs/">API docs</a></p>
</div>

Players query the database by IMDb ID. When a segment is known for an episode, the player jumps past it or shows a skip button. Segments are submitted by the community, voted on, and moderated.

## Coverage

| Segments | Episodes | Shows | Skips served | API requests served |
|---------:|---------:|------:|-------------:|--------------------:|
| 580,000+ | 182,000+ | 9,700+ | 770,000+ | 47.6M |

Live counters are on the [home page](https://introhater.com). The full database is searchable in the [catalog](https://introhater.com/catalog.html).

Every show also has its own page: `introhater.com/show/` followed by an IMDb, TMDB, or TVDB show ID. A carried show's page lists its skip times episode by episode, the full-page form of the catalog view. A show we do not carry yet gets a page too, showing what is missing as part of the public work queue. The show list behind those pages is the public Wikidata cross-reference set: 83,742 series with their IDs and titles (a first year for 83 percent of them), held in memory and rebuilt about once a day, so the pages cost the database nothing.

## Clients

| Client | What it does | Get it |
|--------|--------------|--------|
| **Browser extension** | Skips on Netflix, Disney+, Max, Hulu, Prime Video, Peacock, Paramount+, Apple TV+, Crunchyroll, Stremio Web, and Plex Web. Per-type controls (auto-skip, button, or off), seek-bar markers, and in-player segment submission with no account. On sites without a dedicated integration, a fallback reads a TMDB ID from the page itself and skips by TMDB lookup when the season and episode are clear; that path never submits timings. | [Chrome Web Store](https://chromewebstore.google.com/detail/intro-hater/jmcpbmieghlpjknnafoaejjodiefhppf) · [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/intro-hater/) |
| **Stremio addon** | Serves your debrid streams with skip segments applied. Works in Stremio on every platform. | [Setup page](https://introhater.com/stremio.html) |
| **Stremio Enhanced plugin** | Adds skipping inside the Stremio Enhanced app. Listed in the Stremio Enhanced plugin registry. | [Plugin registry](https://github.com/REVENGE977/stremio-enhanced-registry) · [Download](https://introhater.com/downloads/introhater.plugin.js) |
| **Jellyfin plugin** | Media Segments provider for Jellyfin 10.10+. See below. | [Repository manifest](https://introhater.com/jellyfin-repo.json) |
| **Emby plugin** | Media Segments provider for Emby servers. | [Repository manifest](https://introhater.com/emby-repo.json) |
| **Kodi add-on** | Skip prompts and buttons in Kodi. Install from inside Kodi via the repository: add https://introhater.com/kodi/ as a File manager source, install the repository zip from it, then install IntroHater from the repository. | [Repository zip](https://introhater.com/kodi/repository.introhater-1.0.0.zip) · [Direct add-on zip](https://introhater.com/downloads/plugin.video.introhater-1.0.0.zip) |
| **mpv script** | Automatic skipping in the mpv player. | [Download](https://introhater.com/downloads/mpv/1.0.1/introhater.lua) |
| **npm package** | Client library for Node integrations. | [npm](https://www.npmjs.com/package/introhater) |

Every install route is also listed on the [install page](https://introhater.com/configure.html).

## Integrations

Third-party projects that read IntroHater timings and skip with them in their own players.

| Project | What it does |
|---------|--------------|
| [Jacktook](https://github.com/Sam-Max/plugin.video.jacktook) | Kodi add-on. Uses IntroHater as a skip source for intros, recaps, and endings during playback. |
| [AnimES](https://github.com/Pigamer37/animeflv-stremio-addon) | Stremio anime add-on. Works with IntroHater when playback opens through Cinemeta (or any IMDb-ID meta addon): the client reads IntroHater timings by IMDb ID while AnimES supplies the streams. |
| [Skippy](https://github.com/jonnypuma/service.skippy) | Kodi add-on. Reads IntroHater as a selectable segment source with a user-controlled source order, and can submit segments back with a write key. |

One more addon is in pilot and will be listed here once its integration is confirmed working.

Building on IntroHater: the read API is keyless, so any player or addon can look up segments today. If you want to send timings back, write keys with the `write:segments` scope are self-serve: sign in to the [API console](https://introhater.com/api-keys.html) and tick the option when creating a key, or enable submissions on a key you already have. Submissions land unverified in the moderation queue under your account (100/hour, 500/day per key). Full reference: [introhater.com/api-docs](https://introhater.com/api-docs/).

## How it works

1. A player asks IntroHater for segments for an IMDb ID (`tt1234567`, or `tt1234567:1:5` for season 1, episode 5).
2. IntroHater checks its database, then the video's embedded chapters as a fallback.
3. With segment data, the client skips: the Stremio addon generates an HLS manifest with the segments cut out, the extension seeks past them in the page's player, and the Jellyfin/Emby plugins hand the times to the player's native segment support.
4. Without segment data, playback is untouched.

For the Stremio addon, your debrid account (Real-Debrid, TorBox, Premiumize, or AllDebrid) fetches the streams through an aggregator you configure, such as AIOStreams or Comet. IntroHater itself stores no streams and keeps no copy of your debrid key: install links carry an opaque token, and the configuration behind it is stored encrypted server-side.

### Submitting segments

- On the web: [contribute page](https://introhater.com/contribute.html), signed in or with a debrid key.
- In the browser extension: mark the start and end on the video and submit. No account or API key; submissions carry a random per-device ID.
- Through the [API](https://introhater.com/api-docs/).

Submissions from identities without history are reviewed by moderators before they go live.

## IntroHater for Jellyfin

The Jellyfin plugin is a Media Segments provider for Jellyfin 10.10 and newer, and it lives in this repository: [`jellyfin-provider/`](jellyfin-provider/).

For each episode or movie in your library, the plugin looks up the item's IMDb ID in the IntroHater database and hands the segment times to Jellyfin through its Media Segments API. Jellyfin clients then show their built-in Skip button. No audio fingerprinting, no file analysis, and playback is not modified. Because Jellyfin plays your local files itself, this also covers files the Stremio addon's stream cutting cannot touch, such as MKV files on TV apps.

Install (about a minute):

1. In Jellyfin: **Dashboard → Plugins → Repositories** → add a repository with the URL **`https://introhater.com/jellyfin-repo.json`**
2. **Dashboard → Plugins → Catalog** → install **IntroHater**, then restart Jellyfin
3. **Dashboard → Libraries** → enable **IntroHater** under each library's **Media Segment Providers**, then run the Media Segment Scan task

Your items need IMDb IDs from normal metadata scanning. The plugin works out of the box with a built-in public read-only key; for your own rate-limit budget you can paste a personal API key (from the [API console](https://introhater.com/api-keys.html)) into the plugin's settings. Full details: [`jellyfin-provider/README.md`](jellyfin-provider/README.md).

## API

| Endpoint | Method | Description |
|----------|:------:|-------------|
| `/api/stats` | GET | Global statistics |
| `/api/leaderboard` | GET | Top contributors |
| `/api/catalog` | GET | Searchable segment catalog |
| `/api/activity` | GET | Recent contributions |
| `/api/v1/segments/:videoId` | GET | Segments for a video (IMDb, Kitsu, MAL, AniList, TMDB or TVDB ID) |
| `/api/v1/segments/:videoId/absence` | GET | Confirmed-none flags for an episode (no Intro / Recap / Credits) |
| `/api/v1/skipSegments` | GET | SponsorBlock-compatible segment lookup |

Segment reads also accept anime IDs: address an episode as
`mal:<malId>:<episode>` or `anilist:<anilistId>:<episode>` in place of the
IMDb episode ID, or use the query form
`GET /api/v1/segments?mal_id=<malId>&episode=<episode>` (the same
`mal_id` / `anilist_id` / `episode` parameters work on `/api/v1/skipSegments`).
The episode number is the number inside the anime entry.

Reads also accept TMDB and TVDB show IDs: address an episode as
`tmdb:<showId>:<season>:<episode>` or `tvdb:<showId>:<season>:<episode>`
(TVDB's default episode order), the bare `tmdb:<showId>` or
`tvdb:<showId>` for a series or movie root, or the query form
`GET /api/v1/segments?tmdb_id=<showId>&season=<season>&episode=<episode>`
(likewise `tvdb_id`). Coverage at launch (December 2026): TMDB IDs
resolve for 7,653 of the 8,670 shows in the catalog and segment store,
TVDB IDs for 6,107; an unmapped ID answers like an unknown IMDb ID.

An episode can also be confirmed to have no segment of a label:
`GET /api/v1/segments/:videoId/absence` reports which of Intro, Recap
and Credits carry a moderator-approved absence assertion, and a
`POST /api/v1/segments` body of `{ "videoId": ..., "absent": true,
"label": "Intro" }` files such an assertion into the moderation queue
(it never creates a segment).

Overview: [introhater.com/api.html](https://introhater.com/api.html) · Full reference: [introhater.com/api-docs](https://introhater.com/api-docs/) · Rate limits: [docs/RATE-LIMITS.md](docs/RATE-LIMITS.md)

Personal API keys are managed in the [API console](https://introhater.com/api-keys.html). Keys are stored as SHA-256 hashes.

## Self-hosting

Production at introhater.com is self-hosted on Oracle Cloud behind Cloudflare. To run your own instance:

Prerequisites: Node.js 20+, MongoDB, FFmpeg.

```bash
git clone https://github.com/introhaterapp/IntroHater.git
cd IntroHater
npm install
cp .env.example .env   # edit with your settings
npm run build          # Astro frontend → dist/
npm start              # http://localhost:7005
```

Required environment: `MONGODB_URI`. Optional: `OMDB_API_KEY`, `ADMIN_PASSWORD`, `PORT` (default 7005). See `.env.example` for the full list.

Docker:

```bash
docker-compose up -d   # MongoDB + IntroHater
```

or

```bash
docker build -t introhater .
docker run -d -p 7005:7005 \
  -e MONGODB_URI=mongodb://host.docker.internal:27017/introhater \
  --name introhater introhater
```

A `render.yaml` is kept in the repo as a fallback deploy option for Render.

## Development

```bash
npm run test:unit    # jest unit tests
npm run test:all     # unit + integration
```

Backend: Node.js and Express. Frontend: Astro (static build in `dist/`, served by Express). Database: MongoDB. Media processing: FFmpeg/FFprobe. Stremio integration: `stremio-addon-sdk`.

## Contributing

- **Segments:** the fastest way to help is adding missing timings on the [contribute page](https://introhater.com/contribute.html) or from the extension.
- **Bugs and ideas:** open an issue with reproduction steps.
- **Code:** fork, develop, open a pull request. See [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md).

## License

Code: MIT (see `LICENSE`).
Segment data: ODbL v1.0 — attribute IntroHater (see `docs/LICENSE`).
