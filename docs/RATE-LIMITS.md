# IntroHater — Rate Limit Table

Every limiter enforced by the server, in one place. Constants live in
`src/config/constants.js` (`SECURITY.RATE_LIMITS`) unless noted.
"Arch item 5" rows were added or first wired up in the security
hardening pass; before it, several limits existed as constants that
no route actually enforced (called out explicitly below).

| Surface | Limit | Keyed by | Enforced in |
| --- | --- | --- | --- |
| All `/api/*` (global) | 5000 / hour | IP | `server.js` |
| `/api/v1/*` reads + segment writes | 100 / 15 min | API key (fallback IP) | `src/routes/v1.js` (`apiLimiter`) |
| `GET /api/v1/segments/:videoId`, `GET /api/v1/skipSegments` | 300 / 15 min (env `PUBLIC_READ_RATE_LIMIT`) | API key, or IP for anonymous reads | `src/routes/v1.js` (`publicReadLimiter`) — Phase 0 |
| `/api/v1/segments/export`, `/changes` | 600 / 15 min (env `API_SYNC_RATE_LIMIT`) | API key | `src/routes/v1.js` (`syncLimiter`) |
| `POST /api/admin/login` | **5 / 15 min** (env `ADMIN_LOGIN_MAX`, `ADMIN_LOGIN_WINDOW_MS`) | IP | `src/routes/moderation.js` — arch item 5 |
| `/api/admin/*` (other) | global limit + session cookie required | IP | `server.js`, `src/middleware/adminAuth.js` |
| `/api/keys/*` (API-key console) | 120 / 15 min + OIDC session required | IP | `server.js` — arch item 5 |
| `/login`, `/callback`, `/logout` (OIDC pages) | 60 / 15 min | IP | `server.js` — arch item 5 |
| Playback paths at `/` (see below) | 600 / 15 min (env `PLAYBACK_RATE_LIMIT_MAX`) | IP | `server.js` — arch item 5 |
| `POST /api/submit` | 10 / 15 min | IP | `src/routes/submissions.js` — wired in arch item 5 |
| `POST /api/report` | 5 / 15 min | IP | `src/routes/submissions.js` — wired in arch item 5 |
| `POST /api/generate-token` | 10 / 15 min | IP | `src/routes/submissions.js` — arch item 5 |
| `POST /api/validate-config` | 10 / 15 min | IP | `src/routes/api.js` — arch item 5 |
| `POST /api/track/skip` | global limit only (deliberate) | IP | — |
| `GET /vote/*` (Stremio vote links) | **none** (deliberate, flagged below) | — | — |
| `/hls/interstitial/*`, `/sub/status/*` | none (deliberate) | — | — |

## Playback paths — sizing reasoning

The HLS and addon routers are mounted at `/`, outside the `/api/`
global limiter, and manifest generation does per-request ffprobe /
upstream work. The playback limiter (600 / 15 min / IP) covers exactly
the work-doing paths:

- `/hls/manifest.m3u8` and `/:config/hls/manifest.m3u8`
- `/play`
- `/manifest.json` and `/:config/manifest.json`
- `/stream/*` and `/:config/stream/*` (Stremio stream lists)

A real viewer is nowhere near this: a VOD session fetches one
manifest per rendition, players reload VOD manifests rarely, and
Stremio fetches a stream list per title the user opens. 600/15 min
allows ~40 requests/minute sustained — a household behind one NAT IP
with several simultaneous viewers still fits — while capping
scripted manifest-generation abuse at a level the single Render
instance can absorb. Media bytes never transit this server
(byte-range playlists reference the debrid file directly), so there
is no media-segment hot path to exempt. The interstitial asset
routes and `/sub/status` are static/tiny and intentionally unmatched.

## Deliberate non-limits

- **`/api/track/skip`** fires once per real skip during playback;
  per-IP throttling would punish binge sessions. The abuse control
  is the one-time token itself (decision D-1: strict single-use
  tokens, verified server-side), plus the global limiter.
- **`/hls/interstitial/*`** serves a 3 KB static asset; **`/sub/status`**
  returns a tiny JSON file read. Neither does upstream work.

## Flags (recommendations, not silent changes)

1. **`VOTING` constant (5/hour) is mis-sized and was never wired.**
   `/vote/:action/:videoId` is a link Stremio renders per segment; a
   viewer who votes on every prompt in a binge session can exceed
   5/hour legitimately, and a 429 there breaks the redirect the link
   exists for. Recommendation: if vote abuse ever needs a limit, use
   ~60/hour/IP. Left unwired in arch item 5 rather than risk breaking
   the vote flow.
2. **`SUBMISSION` constant (5/hour + 2 s min gap) is also unused.**
   The live submit flow is covered by `SUBMIT` (10/15 min). The
   constant should either be deleted or deliberately adopted —
   keeping dead limits around invites exactly the "we have a limit"
   false confidence this pass removed elsewhere.
3. **The v1 per-key limit (100/15 min) is shared by every user of the
   built-in public read-only key** (`introhater_mpv_client`), which
   the SponsorBlock endpoint and the Jellyfin plugin use by default.
   A popular client release could exhaust that bucket for everyone
   behind it. Recommendation: watch 429s on `skipSegments`; if they
   appear, give the public key its own higher read bucket rather than
   raising the limit for all keys.
   **Phase 0 note:** with `PUBLIC_READ_ENABLED=true`, keyless reads on
   `GET /api/v1/segments/:videoId` and `GET /api/v1/skipSegments` get a
   synthetic anonymous identity (`_id: null`), so `publicReadLimiter`
   buckets them **per IP** (300/15 min, env `PUBLIC_READ_RATE_LIMIT`)
   rather than into this shared public-key bucket. Clients that can go
   keyless should; the public key remains for clients that send it, and
   keyed requests on the two read routes are also served under
   `publicReadLimiter`. Writes, export/changes, and stats still require
   a key. Rollback is one env var: unset `PUBLIC_READ_ENABLED`.
4. **The global 5000/hour is high for a JSON API** but it also sits
   in front of Stremio-adjacent `/api` traffic from shared IPs;
   tightening it is a product decision, not a security fix. Left as
   is.
