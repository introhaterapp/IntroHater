# IntroHater — Integrator Guide

For external players, plugins, and services that want IntroHater skip
segments **without** going through Stremio playback. (The Stremio addon /
playback surface is documented separately in
[STREMIO_PROTOCOL.md](STREMIO_PROTOCOL.md); the full REST reference is the
OpenAPI spec at `/api/swagger.json`.)

All endpoints below are under `/api/v1` and share the same auth:

- **Auth:** API key in the `X-API-Key` header, with the `read:segments`
  permission. (One public read key exists for the mpv client; plugin
  authors should get their own key from the API console.)
- **IDs:** segments are keyed by IMDb-style video IDs — `tt0903747:1:1`
  is series `tt0903747`, season 1, episode 1. Movies/series roots are the
  bare IMDb ID (`tt0903747`). Kitsu IDs (`kitsu:<id>:<episode>`) also work
  anywhere an ID is accepted.
- **Times:** seconds into the episode (numbers; per-item reads round to
  whole seconds because overlapping community segments are merged).

## Which surface should my client use?

| Your client | Use | Why |
|---|---|---|
| Already speaks **SponsorBlock** (plugin, fork, script) | `GET /api/v1/skipSegments` | Drop-in wire format; only the base URL, the API key, and the ID scheme differ from upstream SponsorBlock. |
| Player/plugin doing **live per-episode lookup** in IntroHater's native shape (Jellyfin, Kodi, mpv, Emby, alternative Stremio clients) | `GET /api/v1/segments/{videoId}` | Full native segment data (label, votes, verified, seriesSkip), ETag/Last-Modified so polling is cheap (304s). |
| Service **mirroring the whole database** locally | `GET /api/v1/segments/export` once, then `GET /api/v1/segments/changes` to stay current | No per-episode request storm; cursor pagination; see the sync notes below. |
| One-off / no key | `GET /api/segments/{videoId}` (unversioned) | Unauthenticated native lookup. Fine for scripts; versioned endpoints are the stable contract for real integrations. |

Rule of thumb: **seek-based clients** (anything that controls its own
player) should use one of the lookup endpoints; **mirrors** should use
export + changes.

**Jellyfin:** a ready-made Media Segments provider plugin ships in this
repository — see the [`jellyfin-provider/`](../jellyfin-provider/) folder
(IMDb-id lookup against the endpoints above, optional local sync via
export + changes, native client Skip button on Jellyfin ≥ 10.10).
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
X-API-Key: <key with read:segments>
```

This is the [SponsorBlock API](https://wiki.sponsor.ajay.app/w/API_Docs)
shape, mounted under `/api/v1` so it inherits the v1 router's API-key
auth, permission check, and rate limiting — the unversioned `/api`
namespace uses debrid-key auth and is the wrong surface for it. Two
deliberate differences from upstream SponsorBlock:

1. **`videoID` is an IMDb episode ID, not a YouTube ID.** SponsorBlock
   clients must translate their item's IMDb ID (most media centers have
   it) into `tt…:season:episode` form.
2. **An API key is required** (upstream SponsorBlock is unauthenticated).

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
- **Not present:** `videoDuration` (IntroHater does not store episode
  runtimes) and `userID` (contributor identities are never exposed, same
  as the bulk export).

### Category mapping

IntroHater stores a `label`; the endpoint translates it:

| Stored label | SponsorBlock category | Note |
|---|---|---|
| `Intro`, `OP` | `intro` | `OP` is an anime opening. |
| `Outro`, `Credits`, `ED` | `outro` | SponsorBlock files end credits under `outro`. |
| `Recap`, `Preview` | `preview` | SponsorBlock's `preview` category explicitly covers recaps and previews. A recap is **not** mapped to `intro`. |
| anything else | — | Omitted from this endpoint; still available via the native endpoints. |

## Bulk export + delta sync

```
GET /api/v1/segments/export?limit=1000&cursor=0
GET /api/v1/segments/changes?since=2026-12-01T00:00:00.000Z&limit=1000&cursor=0
```

Both return the native flat shape in an envelope
`{ generatedAt, total, count, nextCursor, segments: [...] }`, sorted by
`(videoId, start)`; page by feeding `nextCursor` back as `cursor` until
it comes back `null`. Each segment is
`{ videoId, start, end, label, votes, verified, seriesSkip, createdAt }`.

Sync notes:

- `changes` is **creation-time only**: segments carry no per-segment
  `updatedAt`, so votes/edits to older segments do not appear. Reconcile
  with a full `export` periodically.
- Both endpoints send ETags — send `If-None-Match` and take the `304`.
- The sync endpoints have a larger rate budget than the per-item
  endpoints (default 600 requests / 15 min per key vs 100), sized for
  paging through the full store.

## Per-item native lookup

```
GET /api/v1/segments/tt0903747:1:1
```

Returns the merged native segments for one episode as a bare JSON array
(`[]` when none — unlike the SponsorBlock endpoint, this one does not
404). Series-root IDs return every episode's segments. Supports
ETag/Last-Modified conditional requests.
