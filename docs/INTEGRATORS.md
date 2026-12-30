# IntroHater — Integrator Guide

For external players, plugins, and services that want IntroHater skip
segments **without** going through Stremio playback. (The Stremio addon /
playback surface is documented separately in
[STREMIO_PROTOCOL.md](STREMIO_PROTOCOL.md); the full REST reference is the
OpenAPI spec at `/api/swagger.json`.)

All endpoints below are under `/api/v1`. Auth depends on the surface:

- **Reads are public — no key required.** The per-item lookup and the
  SponsorBlock endpoint (`GET /api/v1/segments/{videoId}` and
  `GET /api/v1/skipSegments`) work with no credentials; anonymous
  requests are rate-limited per IP. Sending an API key
  (`X-API-Key` header, `read:segments` permission) on a read is
  optional and gives your client its own rate-limit budget.
- **Writes and stats stay keyed.** Submitting segments and
  `GET /api/v1/stats` require an API key with the matching
  permission. Write keys are self-serve: sign in to the
  [API console](https://introhater.com/api-keys.html), tick "Allow
  this key to submit segments" when creating a key, or use "Enable
  submissions" on a key you already have. See
  [Submitting segments](#submitting-segments) below.
- **IDs:** segments are keyed by IMDb-style video IDs — `tt0903747:1:1`
  is series `tt0903747`, season 1, episode 1. Movies/series roots are the
  bare IMDb ID (`tt0903747`). Kitsu IDs (`kitsu:<id>:<episode>`) also work
  anywhere an ID is accepted.
- **Anime IDs:** on the segment read endpoints, a read can also be
  addressed by the episode's MyAnimeList or AniList entry:
  `mal:<malId>:<episode>` or `anilist:<anilistId>:<episode>` in place
  of the IMDb episode ID, or with query parameters
  (`GET /api/v1/segments?mal_id=52991&episode=1`, and the same
  `mal_id` / `anilist_id` / `episode` parameters on
  `/api/v1/skipSegments`). The episode number is the number inside the
  anime entry (its own episode 1, 2, 3...); each entry belongs to one
  season of its IMDb show. An anime ID with no known IMDb mapping
  answers exactly like an unknown IMDb ID (empty list, or 404 on the
  SponsorBlock endpoint).
- **TMDB and TVDB IDs:** on the same read endpoints, an episode can
  also be addressed by its TMDB or TVDB show ID:
  `tmdb:<showId>:<season>:<episode>` or
  `tvdb:<showId>:<season>:<episode>` in place of the IMDb episode
  ID, the bare `tmdb:<showId>` / `tvdb:<showId>` for a series or
  movie root, or with query parameters
  (`GET /api/v1/segments?tmdb_id=1396&season=1&episode=1`, and the
  same `tmdb_id` / `tvdb_id` / `season` / `episode` parameters on
  `/api/v1/skipSegments`). Season and episode are the provider's
  own numbers; TVDB addressing uses TVDB's default (official)
  episode order, not its DVD or absolute orders. Coverage at
  launch (December 2026): TMDB IDs resolve for 7,653 of the 8,670
  shows in the catalog and segment store, TVDB IDs for 6,107; the
  translation table rebuilds daily from public cross-reference
  data and only carries unambiguous mappings for shows in the
  catalog. An ID with no known IMDb mapping answers exactly like
  an unknown IMDb ID.
- **Confirmed-none flags:** an empty segment list cannot say
  whether an episode's intro is untimed or genuinely absent.
  `GET /api/v1/segments/{videoId}/absence` separates the two: it
  answers `{ videoId, absent: { Intro, Recap, Credits } }` with a
  boolean per label, true only when a moderator-approved absence
  assertion confirms the episode has no such segment. The same
  flags appear on the per-episode payloads of
  `GET /api/v1/shows/{imdbId}/episodes` as an `absent` object on
  the episodes that carry one (and the label leaves that
  episode's `missing` list). See
  [Asserting an absence](#asserting-an-absence) for how flags get
  set.
- **Times:** seconds into the episode (numbers; per-item reads round to
  whole seconds because overlapping community segments are merged).

## Which surface should my client use?

| Your client | Use | Why |
|---|---|---|
| Already speaks **SponsorBlock** (plugin, fork, script) | `GET /api/v1/skipSegments` | Drop-in wire format; only the base URL and the ID scheme differ from upstream SponsorBlock. No key needed, same as upstream. |
| Player/plugin doing **live per-episode lookup** in IntroHater's native shape (Jellyfin, Kodi, mpv, Emby, alternative Stremio clients) | `GET /api/v1/segments/{videoId}` | Full native segment data (label, votes, verified, seriesSkip, confidence, submissionCount), ETag/Last-Modified so polling is cheap (304s). |
| Service checking **many episodes for its users** | `GET /api/v1/segments/{videoId}` per episode, cached on your side | There is no bulk export; see the note below. Repeat lookups are cheap and expected. |
| One-off / no key | `GET /api/segments/{videoId}` (unversioned) | Unauthenticated native lookup. Fine for scripts; versioned endpoints are the stable contract for real integrations. |

Rule of thumb: **seek-based clients** (anything that controls its own
player) should use one of the lookup endpoints.

**Jellyfin:** a ready-made Media Segments provider plugin ships in this
repository — see the [`jellyfin-provider/`](../jellyfin-provider/) folder
(IMDb-id lookup against the endpoints above, native client Skip
button on Jellyfin ≥ 10.10).
Released as v1.0.0.0 (GitHub Release tag `jellyfin-provider-v1.0.0.0`);
end users install it from the Jellyfin plugin Catalog via the IntroHater
plugin repository manifest served at
`https://introhater.com/jellyfin-repo.json` (the manifest source is
[`docs/jellyfin-repo.json`](jellyfin-repo.json) in this repo, and its
`sourceUrl` points at the release zip with an MD5 `checksum`). Verified
end-to-end on Jellyfin 10.10.7: library scan → provider lookup → Media
Segments API, the sync task, and a fresh-container Catalog install.

## SponsorBlock endpoint

```
GET /api/v1/skipSegments?videoID=tt0903747:1:1&categories=["intro","outro"]
```

This is the [SponsorBlock API](https://wiki.sponsor.ajay.app/w/API_Docs)
shape, mounted under `/api/v1` so it inherits the v1 router's
permission check and rate limiting — the unversioned `/api`
namespace uses debrid-key auth and is the wrong surface for it. One
deliberate difference from upstream SponsorBlock:

1. **`videoID` is an IMDb episode ID, not a YouTube ID.** SponsorBlock
   clients must translate their item's IMDb ID (most media centers have
   it) into `tt…:season:episode` form.

Like upstream, this endpoint is unauthenticated. Anonymous requests
are rate-limited per IP; an API key is optional and only gives the
request its own rate-limit budget.

### Parameters

| Param | Required | Notes |
|---|---|---|
| `videoID` | yes | IntroHater video ID, e.g. `tt0903747:1:1`. Missing → `400`. |
| `categories` | no | JSON array of SponsorBlock categories, e.g. `["intro","outro"]`. Omit for all categories. |
| `category` | no | Single-category convenience form (`category=intro`); combined with `categories` when both are given. |
| `actionTypes` | no | JSON array. All IntroHater segments are `skip`; a request that excludes `skip` matches nothing. |
| `service` | no | Accepted and ignored (upstream uses it for YouTube/etc.). |

### Response

`200` with a JSON array, sorted by start time:

```json
[
  {
    "segment": [0, 92],
    "UUID": "0f8e2c1a-…",
    "category": "intro",
    "actionType": "skip",
    "locked": 0,
    "votes": 3
  }
]
```

- `404` when the video is unknown **or** no segments match the requested
  categories — SponsorBlock semantics (not `200` + `[]`).
- `UUID` is deterministic (UUID v5 over videoId + category + start +
  end): stored segments carry no id, so the same segment yields the same
  UUID on every request.
- `locked` is `1` for verified segments, else `0`.
- `confidence` (0 to 1) and `submissionCount` ride along when the
  native segment carries them: how strongly the stored evidence
  backs the timing, and how many stored submissions agree on it.
  Clients that do not know the fields can ignore them.
- **Not present:** `videoDuration` (IntroHater does not store episode
  runtimes) and `userID` (contributor identities are never exposed, same
)

### Category mapping

IntroHater stores a `label`; the endpoint translates it:

| Stored label | SponsorBlock category | Note |
|---|---|---|
| `Intro`, `OP` | `intro` | `OP` is an anime opening. |
| `Outro`, `Credits`, `ED` | `outro` | SponsorBlock files end credits under `outro`. |
| `Recap`, `Preview` | `preview` | SponsorBlock's `preview` category explicitly covers recaps and previews. A recap is **not** mapped to `intro`. |
| anything else | — | Omitted from this endpoint; still available via the native endpoints. |

## Submitting segments

```
POST /api/v1/segments
X-API-Key: <a key with the write:segments permission>
Content-Type: application/json

{ "videoId": "tt0903747:1:1", "start": 228, "end": 246,
  "label": "Intro", "sourceDuration": 2820 }
```

- **Getting a write key:** any signed-in user can create one in the
  [API console](https://introhater.com/api-keys.html) (tick "Allow
  this key to submit segments"), or enable submissions on an
  existing key from the same page. The key value never changes when
  submissions are enabled on it.
- **Body:** `videoId`, `start`, `end` are required; `label` is one
  of Intro, Recap, Outro, Credits, Preview (default Intro);
  `sourceDuration` (the runtime in seconds of the file you timed)
  is optional and helps reviewers place the timing.
- **Answers:** `201` with the stored segment when the submission is
  accepted into the queue; `409` when the same timing is already on
  file for that episode and label; `400` for malformed input; `403`
  when the key lacks `write:segments`.
- **Moderation:** submissions land unverified in the moderation
  queue under your account and only serve once they agree with
  other submissions or a reviewer approves them. A write key
  confers no trust shortcut.
- **Limits:** self-serve write keys are capped at 100 submissions
  per hour and 500 per day per key, on top of the general keyed
  request budget.

## Asserting an absence

When an episode has no intro (or no recap, or no credits) at all,
say so instead of leaving it indistinguishable from an untimed
episode. The same submit endpoint takes an absence assertion:

```
POST /api/v1/segments
X-API-Key: <redacted>
Content-Type: application/json

{ "videoId": "tt0903747:1:1", "absent": true, "label": "Intro" }
```

- **Body:** `videoId` (an episode ID), `absent: true`, and
  `label`, one of Intro, Recap or Credits. No `start` or `end`;
  an assertion never creates a segment.
- **Answers:** `201` with the assertion pending; `409` when a
  live assertion for that episode and label is already on file,
  or a verified segment of that label already exists; `400` for a
  non-episode ID or a label outside the three; `403` when the key
  lacks `write:segments`. The device-identity door
  (`X-Device-Id`, no key) accepts the same body shape.
  Assertions count toward the same per-key submit caps as
  segment submissions.
- **Moderation:** assertions land pending in the same moderation
  queue as unverified segments, under the submitter's account,
  and count toward the submitter's source reputation the same
  way (approved and standing counts in their favor; rejected, or
  later contradicted by an approved segment, counts against).
  Only a moderator-approved assertion sets the confirmed-none
  flag on reads, and a verified segment of that label supersedes
  the assertion: the flag clears and stays clear.

Native read responses also carry two evidence fields per segment:
`submissionCount` (how many stored submissions agree on the timing;
deleted submissions never count) and `confidence` (0 to 1: 0.5
base, +0.2 when verified, +0.05 per net community ballot capped at
±0.2, +0.05 per additional agreeing submission capped at +0.25,
−0.1 per user report).

## No bulk export

There is no endpoint that hands over the whole database, and no
delta feed. Clients look segments up per episode and cache on their
side. API keys are monitored for harvest patterns: a key whose
lookups are almost always a brand-new show that is never queried
again is suspended automatically. Serving viewers looks nothing
like that — the same shows come back constantly — so normal
integrations never trip it.

## Data license

The segment data served by this API — per-item reads and the
SponsorBlock endpoint — is available
under the **Open Database License (ODbL) v1.0**
(<https://opendatacommons.org/licenses/odbl/1-0/>). You may use,
share, and adapt the data, including commercially, provided you
attribute IntroHater and keep derived databases open under the
same license, as the ODbL requires.

The ODbL covers the **data only**. The IntroHater code in this
repository is under its own license (see the repository's LICENSE
file); using the API does not license the code, and the code license
does not restrict the data.

## Stremio addon surface

This guide covers the REST API. The Stremio addon and playback
protocol (manifest, stream, HLS, and subtitle endpoints) is documented
separately in [STREMIO_PROTOCOL.md](STREMIO_PROTOCOL.md).
