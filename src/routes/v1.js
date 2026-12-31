const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const skipService = require('../services/skip-service');
const userService = require('../services/user-service');
const eventsService = require('../services/events');
const durationObs = require('../services/duration-observations');
const { SECURITY, SEGMENTS } = require('../config/constants');
const { apiKeyAuth, publicReadAuth, createRateLimiter, requirePermission } = require('../middleware/apiAuth');
const { sendJsonWithETag } = require('../utils/http-cache');
const { toSponsorBlockResponse } = require('../utils/sponsorblock');
const { isValidVideoId, isValidReadId, isValidSegmentTimes } = require('../utils/validate');
const { foldShowSegmentRows, mapsFromSegmentSummary, summaryEpisodesFromFold } = require('../utils/segment-summary');
const { parseEpisodeKey, computeCoverage } = require('../utils/coverage');
const animeIdMap = require('../services/anime-id-map');
const externalIdMap = require('../services/external-id-map');
const showPage = require('../services/show-page');
const absenceAssertions = require('../services/absence-assertions');
const log = require('../utils/logger').api;

// OpenAPI components (security schemes, schemas) live in
// src/config/swagger-config.js — the single source. This file only
// carries per-route @swagger annotations.

// Rate limiting for public API — applied per route (not router-wide).
const apiLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 100, // limit each key to 100 requests per window
    message: { error: "Too many requests, please try again later." }
});

// Phase 0 — the two read routes (GET /segments/:videoId, GET
// /skipSegments) carry a larger per-IP budget for anonymous public
// reads. The anonymous identity's _id is null, so this limiter keys it
// per IP; keyed requests on those routes are keyed by key id as usual.
// Default 300/15min, tunable via PUBLIC_READ_RATE_LIMIT.
const publicReadLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: parseInt(process.env.PUBLIC_READ_RATE_LIMIT) || 300,
    message: { error: "Too many requests, please try again later." }
});

// Dec 23, 2026 (Eigeplackter report): a personal API key used to land
// in the SAME 300/15min bucket as anonymous reads, so the "get a free
// key for your own rate limit budget" promise was empty, and a media
// server doing its initial library scan (one lookup per episode) hit
// the cap after ~300 items and stalled for months of scheduled runs.
// Keyed reads now get a real per-key budget: default 3000/15min,
// tunable via KEYED_READ_RATE_LIMIT. Anonymous reads are unchanged,
// and the behavioral harvest guard still applies to every caller.
const keyedReadLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: parseInt(process.env.KEYED_READ_RATE_LIMIT) || 3000,
    message: { error: "Too many requests, please try again later." }
});

// Per-client read budget for media-server clients.
const jellyfinReadLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: parseInt(process.env.JELLYFIN_READ_RATE_LIMIT) || 2000,
    message: { error: "Too many requests, please try again later." }
});

// Dispatch on the identity publicReadAuth resolved: a real API key
// (its _id is set) uses the keyed budget; a media-server client uses
// its own budget; the anonymous public identity (_id null) otherwise
// uses the per-IP public budget.
const readRateLimiter = (req, res, next) => {
    if (req.apiKey && req.apiKey._id) {
        return keyedReadLimiter(req, res, next);
    }
    if (eventsService.clientFor(req, req.originalUrl || req.path) === 'jellyfin') {
        return jellyfinReadLimiter(req, res, next);
    }
    return publicReadLimiter(req, res, next);
};

// Authentication is per-route (Phase 0): the two read routes use
// publicReadAuth (keyless when PUBLIC_READ_ENABLED=true, apiKeyAuth
// otherwise); every other route keeps apiKeyAuth in its chain, so
// writes and stats still require a key exactly as before.

/**
 * @swagger
 * /api/v1/segments/{videoId}:
 *   get:
 *     summary: Get skip segments for a video
 *     description: >
 *       Public read — no API key required. Anonymous requests are
 *       rate-limited per IP; sending a key with the read:segments
 *       permission is optional and gives the request its own
 *       rate-limit budget.
 *     tags: [Segments]
 *     security: []
 *     parameters:
 *       - in: path
 *         name: videoId
 *         required: true
 *         schema:
 *           type: string
 *         description: >
 *           The IMDb ID or Kitsu ID of the video. Anime clients may
 *           instead address an episode by its MyAnimeList or
 *           AniList entry: `mal:<malId>:<episode>` or
 *           `anilist:<anilistId>:<episode>`, where the episode is
 *           the number inside that anime entry. Clients holding a
 *           TMDB or TVDB show ID may address an episode as
 *           `tmdb:<showId>:<season>:<episode>` or
 *           `tvdb:<showId>:<season>:<episode>` (TVDB's default
 *           episode order), or a series/movie root as
 *           `tmdb:<showId>` or `tvdb:<showId>`. Mapped entries
 *           answer exactly what the IMDb episode ID answers; an
 *           unmapped ID answers with an empty list, like an
 *           unknown IMDb ID.
 *     responses:
 *       200:
 *         description: A list of skip segments
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/Segment'
 *             example:
 *               - videoId: tt0903747:1:1
 *                 start: 0
 *                 end: 92.5
 *                 label: Intro
 *                 votes: 3
 *                 verified: false
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: API key lacks the read:segments permission
 */
// Build the anime ID form of a read ID from query parameters:
// exactly one of mal_id / anilist_id, plus an optional episode
// (the episode number inside the anime entry). Returns the
// prefixed ID (mal:<id>[:<episode>] / anilist:<id>[:<episode>]),
// or null when the parameters do not form one.
function animeQueryId(query) {
    const hasMal = query.mal_id !== undefined;
    const hasAnilist = query.anilist_id !== undefined;
    if (hasMal === hasAnilist) return null;
    const raw = hasMal ? query.mal_id : query.anilist_id;
    if (typeof raw !== 'string' || !/^\d{1,10}$/.test(raw)) return null;
    const ns = hasMal ? 'mal' : 'anilist';
    if (query.episode === undefined) return `${ns}:${raw}`;
    if (typeof query.episode !== 'string' || !/^\d{1,4}$/.test(query.episode)) return null;
    const episode = parseInt(query.episode, 10);
    if (!Number.isInteger(episode) || episode < 1) return null;
    return `${ns}:${raw}:${episode}`;
}

// Build the provider ID form of a read ID from query parameters:
// exactly one of tmdb_id / tvdb_id, plus season and episode (the
// provider's own season numbering; TVDB's default order). Returns
// the prefixed ID (tmdb:<id>:<season>:<episode> /
// tvdb:<id>:<season>:<episode>), or null when the parameters do
// not form one.
function providerQueryId(query) {
    const hasTmdb = query.tmdb_id !== undefined;
    const hasTvdb = query.tvdb_id !== undefined;
    if (hasTmdb === hasTvdb) return null;
    const raw = hasTmdb ? query.tmdb_id : query.tvdb_id;
    if (typeof raw !== 'string' || !/^\d{1,10}$/.test(raw)) return null;
    if (typeof query.season !== 'string' || !/^\d{1,3}$/.test(query.season)) return null;
    if (typeof query.episode !== 'string' || !/^\d{1,4}$/.test(query.episode)) return null;
    const season = parseInt(query.season, 10);
    const episode = parseInt(query.episode, 10);
    if (!Number.isInteger(season) || season < 0 || !Number.isInteger(episode) || episode < 1) return null;
    return `${hasTmdb ? 'tmdb' : 'tvdb'}:${raw}:${season}:${episode}`;
}

// Translate a requested read ID through both ID maps: anime IDs
// (mal: / anilist:) first, then provider IDs (tmdb: / tvdb:).
// The namespaces never overlap, and each map returns anything it
// does not own unchanged, so IMDb-addressed responses are
// untouched byte for byte.
async function resolveReadIdChain(requestedId) {
    const afterAnime = await animeIdMap.resolveReadId(requestedId);
    return externalIdMap.resolveReadId(afterAnime);
}
// and the anime query-form route below). requestedId is the ID
// exactly as the client addressed it; it is what the lookup
// event records. The lookup itself runs on the resolved ID:
// anime IDs (mal: / anilist:) are translated to the IMDb ID they
// map to, and every other ID passes through unchanged, so
// IMDb-addressed responses are untouched byte for byte.
async function handleSegmentsRead(req, res, requestedId) {
    try {
        if (!isValidReadId(requestedId)) {
            return res.status(400).json({ error: "Invalid videoId" });
        }
        const startedAt = Date.now();
        const lookupId = await resolveReadIdChain(requestedId);
        const rawSegments = await skipService.getSegmentsWithFallback(lookupId, { withInfo: true, communityOnly: req.query.communityOnly === '1' || req.query.communityOnly === 'true', partner: req.query.partner === 'mystremio' ? 'mystremio' : null }) || [];
        // Lookup event recording (restored in Loop 3 — the deploy36
        // rebuild dropped every recording call from this file).
        eventsService.recordFromRequest({
            type: 'lookup',
            videoId: requestedId,
            endpoint: '/api/v1/segments',
            hit: rawSegments.length > 0,
            // Internal only: sources of the segments served (parity
            // with api.js; the response below strips source). Loop 5:
            // the Loop 3 restore dropped this field from v1 only.
            sources: eventsService.sourcesForSegments(rawSegments),
            status: 200,
            responseTimeMs: Date.now() - startedAt
        }, req, '/api/v1/segments');
        // Duration capture (Phase 0): a client that already knows the
        // duration of the file it is playing may report it with the
        // X-IH-File-Duration header. Recorded fire-and-forget under
        // the client's label; never affects the response.
        const durationHeader = req.headers['x-ih-file-duration'];
        if (durationHeader) {
            const clientLabel = eventsService.clientFor(req, '/api/v1/segments');
            if (['jellyfin', 'emby', 'extension', 'kodi', 'mpv'].includes(clientLabel)) {
                durationObs.recordObservation(lookupId, durationHeader, clientLabel);
            }
        }
        // Player v2 (SPEC section 6 addition 4): every segment also
        // carries referenceDuration (the duration stored on the
        // segment at submission time, or null) and the episode's
        // median observed duration (or null when none recorded). The
        // median read is decoration for the confidence model; it must
        // never fail the lookup.
        let durationMedian = null;
        try { durationMedian = await durationObs.getMedianDuration(lookupId); } catch { durationMedian = null; }
        const segments = rawSegments.map(({ source: _source, contributors: _contributors, ...rest }) => ({
            ...rest,
            referenceDuration: (typeof rest.sourceDuration === 'number' && Number.isFinite(rest.sourceDuration)) ? rest.sourceDuration : null,
            durationObservations: durationMedian
        }));
        const lastModified = (segments || []).reduce((max, s) => {
            const t = s.createdAt ? new Date(s.createdAt) : null;
            return t && (!max || t > max) ? t : max;
        }, null);
        sendJsonWithETag(req, res, segments, lastModified);
    } catch (error) {
        log.error({ err: error, videoId: requestedId }, "Error fetching segments in v1 API");
        res.status(500).json({ error: "Failed to retrieve segments" });
    }
}

router.get('/segments/:videoId', publicReadAuth, readRateLimiter, dailyAnonReadCap, requirePermission('read:segments'), (req, res) => handleSegmentsRead(req, res, req.params.videoId));

/**
 * @swagger
 * /api/v1/segments:
 *   get:
 *     summary: Get skip segments by anime or provider ID
 *     description: >
 *       The query-parameter form of `GET /api/v1/segments/{videoId}`
 *       for clients that hold a MyAnimeList or AniList entry ID, or
 *       a TMDB or TVDB show ID, instead of an IMDb ID. Send exactly
 *       one of `mal_id` or `anilist_id`, plus `episode`: the
 *       episode number inside that anime entry (its own episode
 *       1, 2, 3...). Or send exactly one of `tmdb_id` or
 *       `tvdb_id`, plus `season` and `episode` in that provider's
 *       numbering (TVDB's default episode order). The ID is
 *       translated to the IMDb episode it belongs to and the
 *       answer is exactly what the IMDb-addressed route returns
 *       for it. An ID with no known IMDb mapping answers with an
 *       empty list, like an unknown IMDb ID. Public read, no API
 *       key required.
 *     tags: [Segments]
 *     security: []
 *     parameters:
 *       - in: query
 *         name: mal_id
 *         schema: { type: integer }
 *         description: MyAnimeList entry ID (exactly one of mal_id / anilist_id / tmdb_id / tvdb_id)
 *       - in: query
 *         name: anilist_id
 *         schema: { type: integer }
 *         description: AniList entry ID (exactly one of mal_id / anilist_id / tmdb_id / tvdb_id)
 *       - in: query
 *         name: tmdb_id
 *         schema: { type: integer }
 *         description: TMDB show ID (exactly one of mal_id / anilist_id / tmdb_id / tvdb_id); combine with season and episode
 *       - in: query
 *         name: tvdb_id
 *         schema: { type: integer }
 *         description: TVDB series ID (exactly one of mal_id / anilist_id / tmdb_id / tvdb_id); combine with season and episode
 *       - in: query
 *         name: season
 *         schema: { type: integer }
 *         description: Season number in the provider's numbering, for the tmdb_id / tvdb_id form
 *       - in: query
 *         name: episode
 *         schema: { type: integer }
 *         description: Episode number inside the anime entry, or in the provider season for the tmdb_id / tvdb_id form
 *     responses:
 *       200:
 *         description: A list of skip segments
 *       400:
 *         description: Missing or malformed ID parameters
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: API key lacks the read:segments permission
 */
router.get('/segments', publicReadAuth, readRateLimiter, dailyAnonReadCap, requirePermission('read:segments'), (req, res) => {
    // Exactly one ID family per request: mixing anime and
    // provider parameters is ambiguous and rejected, like a
    // doubled parameter inside one family.
    const hasAnimeParams = req.query.mal_id !== undefined || req.query.anilist_id !== undefined;
    const hasProviderParams = req.query.tmdb_id !== undefined || req.query.tvdb_id !== undefined;
    const built = (hasAnimeParams && hasProviderParams)
        ? null
        : (animeQueryId(req.query) || providerQueryId(req.query));
    if (!built) {
        return res.status(400).json({ error: "Invalid videoId" });
    }
    return handleSegmentsRead(req, res, built);
});

/**
 * @swagger
 * /api/v1/skipSegments:
 *   get:
 *     summary: Get skip segments in SponsorBlock format
 *     description: >
 *       SponsorBlock-compatible read endpoint for clients that already
 *       speak the SponsorBlock wire format. Same data as
 *       `GET /api/v1/segments/{videoId}`, translated: stored labels map to
 *       SponsorBlock categories (Intro/OP to `intro`, Outro/Credits/ED to
 *       `outro`, Recap/Preview to `preview`; unmapped labels are omitted).
 *       Unlike upstream SponsorBlock, `videoID` is an IntroHater IMDb
 *       episode ID (e.g. `tt0903747:1:1`), not a YouTube video ID. No
 *       API key is required — this is a public read, like
 *       `GET /api/v1/segments/{videoId}`. Returns 404 when no segments
 *       match, matching SponsorBlock semantics.
 *     tags: [Segments]
 *     security: []
 *     parameters:
 *       - in: query
 *         name: videoID
 *         required: true
 *         schema: { type: string }
 *         description: IntroHater video ID (IMDb episode ID, e.g. tt0903747:1:1). Anime entries work too, as mal:<malId>:<episode> or anilist:<anilistId>:<episode>, with the episode number inside the anime entry.
 *       - in: query
 *         name: mal_id
 *         schema: { type: integer }
 *         description: MyAnimeList entry ID, as an alternative to videoID; combine with episode. Send exactly one of videoID, mal_id or anilist_id.
 *       - in: query
 *         name: anilist_id
 *         schema: { type: integer }
 *         description: AniList entry ID, as an alternative to videoID; combine with episode. Send exactly one of videoID, mal_id or anilist_id.
 *       - in: query
 *         name: episode
 *         schema: { type: integer }
 *         description: Episode number inside the anime entry, for the mal_id / anilist_id form
 *       - in: query
 *         name: tmdb_id
 *         schema: { type: integer }
 *         description: TMDB show ID, as an alternative to videoID; combine with season and episode. Send exactly one of videoID, mal_id, anilist_id, tmdb_id or tvdb_id.
 *       - in: query
 *         name: tvdb_id
 *         schema: { type: integer }
 *         description: TVDB series ID, as an alternative to videoID; combine with season and episode. Send exactly one of videoID, mal_id, anilist_id, tmdb_id or tvdb_id.
 *       - in: query
 *         name: season
 *         schema: { type: integer }
 *         description: Season number in the provider's numbering, for the tmdb_id / tvdb_id form
 *       - in: query
 *         name: categories
 *         schema: { type: string }
 *         description: 'JSON array of SponsorBlock categories, e.g. ["intro","outro"]. Omit for all categories.'
 *       - in: query
 *         name: category
 *         schema: { type: string }
 *         description: Single-category convenience form of `categories`
 *     responses:
 *       200:
 *         description: Matching segments in SponsorBlock format
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/SponsorBlockSegment'
 *             example:
 *               - segment: [0, 92]
 *                 UUID: 3f6b0f5e-1c2a-5b3c-8d4e-9f0a1b2c3d4e
 *                 category: intro
 *                 actionType: skip
 *                 locked: 0
 *                 votes: 3
 *       400:
 *         description: Missing `videoID` query parameter
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: API key lacks the read:segments permission
 *       404:
 *         description: No segments found for the video (SponsorBlock semantics)
 */
router.get('/skipSegments', publicReadAuth, readRateLimiter, dailyAnonReadCap, requirePermission('read:segments'), async (req, res) => {
    try {
        let videoID = req.query.videoID;
        if (!videoID) {
            // Anime query form: mal_id / anilist_id + episode, as
            // an alternative to videoID (same parameters as the
            // query form of GET /segments). Provider query form:
            // tmdb_id / tvdb_id + season + episode.
            const hasAnimeParams = req.query.mal_id !== undefined || req.query.anilist_id !== undefined;
            const hasProviderParams = req.query.tmdb_id !== undefined || req.query.tvdb_id !== undefined;
            const built = (hasAnimeParams && hasProviderParams)
                ? null
                : (animeQueryId(req.query) || providerQueryId(req.query));
            if (built) {
                videoID = built;
            } else if (req.query.mal_id !== undefined || req.query.anilist_id !== undefined || req.query.episode !== undefined
                || req.query.tmdb_id !== undefined || req.query.tvdb_id !== undefined || req.query.season !== undefined) {
                return res.status(400).json({ error: "Invalid videoID" });
            } else {
                return res.status(400).json({ error: "Query parameter 'videoID' is required" });
            }
        }
        if (!isValidReadId(videoID)) {
            return res.status(400).json({ error: "Invalid videoID" });
        }
        const startedAt = Date.now();
        // Anime IDs are translated to the IMDb ID they map to
        // before the lookup, and the translation target is also
        // what the SponsorBlock response derives its UUIDs from,
        // so an anime-addressed answer is identical to the
        // IMDb-addressed one. Unmapped IDs pass through unchanged.
        const lookupId = await resolveReadIdChain(videoID);
        const segments = await skipService.getSegmentsWithFallback(lookupId, { withInfo: true, communityOnly: req.query.communityOnly === '1' || req.query.communityOnly === 'true', partner: req.query.partner === 'mystremio' ? 'mystremio' : null });
        const result = toSponsorBlockResponse(segments, lookupId, req.query);
        eventsService.recordFromRequest({
            type: 'lookup',
            videoId: videoID,
            endpoint: '/api/v1/skipSegments',
            // Hit means the catalog has segments for this video, even
            // when the requested categories filter the result to a 404.
            hit: (segments || []).length > 0,
            // Internal only: sources of the segments served (parity
            // with api.js; never part of the SponsorBlock response).
            sources: eventsService.sourcesForSegments(segments),
            status: result.length === 0 ? 404 : 200,
            responseTimeMs: Date.now() - startedAt
        }, req, '/api/v1/skipSegments');
        if (result.length === 0) {
            // SponsorBlock semantics: an unknown video, or one whose
            // segments are all outside the requested categories, is a 404,
            // not a 200 with an empty array.
            return res.status(404).json({ error: 'Not Found' });
        }
        const lastModified = (segments || []).reduce((max, s) => {
            const t = s.createdAt ? new Date(s.createdAt) : null;
            return t && (!max || t > max) ? t : max;
        }, null);
        sendJsonWithETag(req, res, result, lastModified);
    } catch (error) {
        log.error({ err: error, videoID: req.query.videoID }, "Error fetching SponsorBlock segments in v1 API");
        res.status(500).json({ error: "Failed to retrieve segments" });
    }
});

/**
 * @swagger
 * /api/v1/segments/{videoId}/absence:
 *   get:
 *     summary: Get confirmed-none flags for an episode
 *     description: >
 *       The episode's confirmed-none flags: for each of Intro,
 *       Recap and Credits, whether a moderator-approved absence
 *       assertion says this episode has no such segment. `true`
 *       means "confirmed none" (someone checked and a moderator
 *       agreed); `false` means either nobody has timed one or
 *       nobody has asserted its absence, and a verified segment
 *       of that label always overrides an assertion. Accepts the
 *       same ID forms as the segment read (IMDb, anime and
 *       provider IDs). Public read, no API key required.
 *     tags: [Segments]
 *     security: []
 *     parameters:
 *       - in: path
 *         name: videoId
 *         required: true
 *         schema:
 *           type: string
 *         description: An episode ID, e.g. tt0903747:1:1
 *     responses:
 *       200:
 *         description: The episode's absence flags
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 videoId:
 *                   type: string
 *                 absent:
 *                   type: object
 *                   properties:
 *                     Intro:
 *                       type: boolean
 *                     Recap:
 *                       type: boolean
 *                     Credits:
 *                       type: boolean
 *       400:
 *         description: Not an episode ID
 */
router.get('/segments/:videoId/absence', publicReadAuth, readRateLimiter, dailyAnonReadCap, requirePermission('read:segments'), async (req, res) => {
    try {
        const requestedId = req.params.videoId;
        if (!isValidReadId(requestedId)) {
            return res.status(400).json({ error: "Invalid videoId" });
        }
        const lookupId = await resolveReadIdChain(requestedId);
        if (!/^tt\d{7,10}:\d{1,3}:\d{1,4}$/.test(lookupId)) {
            return res.status(400).json({ error: "Absence flags require an episode ID" });
        }
        const absent = await absenceAssertions.getApprovedAbsences(lookupId);
        res.json({ videoId: lookupId, absent });
    } catch (error) {
        log.error({ err: error, videoId: req.params.videoId }, "Error fetching absence flags in v1 API");
        res.status(500).json({ error: "Failed to retrieve absence flags" });
    }
});

/**
 * @swagger
 * /api/v1/segments:
 *   post:
 *     summary: Submit a new skip segment
 *     description: >
 *       Requires an API key with the write:segments permission. Any
 *       signed-in user can mint one in the API console (or enable
 *       submissions on an existing key there); submissions land
 *       unverified in the moderation queue under the key's account.
 *       Self-serve keys are capped at 100 submissions per hour and
 *       500 per day per key. To assert instead that an episode has
 *       no segment of a label, send `absent: true` with `videoId`
 *       and `label` (Intro, Recap or Credits) and no start/end:
 *       the assertion lands pending in the same moderation queue
 *       and, once approved, reads report the episode as confirmed
 *       to have no such segment. Assertions never create segments.
 *     tags: [Segments]
 *     security:
 *       - ApiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [videoId]
 *             properties:
 *               videoId:
 *                 type: string
 *               start:
 *                 type: number
 *                 description: Required unless absent is true
 *               end:
 *                 type: number
 *                 description: Required unless absent is true
 *               label:
 *                 type: string
 *                 default: Intro
 *               absent:
 *                 type: boolean
 *                 description: When true, asserts the episode has no segment of the label (Intro, Recap or Credits); start and end are omitted
 *     responses:
 *       201:
 *         description: Segment submitted successfully
 *       400:
 *         description: Invalid input
 *       403:
 *         description: Insufficient permissions
 */
// Device-identity submissions (extension contribution flow v2): a client
// with no API key and no debrid account presents an X-Device-Id header
// (dev_ + 32 hex, generated locally by the extension). The contributor
// identity is the SHA-256 of that ID, prefixed dev:, and segments land
// UNVERIFIED — addSkipSegment only trusts named sources — so they sit in
// the moderation queue until a human approves them. The moderation queue
// and this rate limit carry the abuse load; the device ID is an identity,
// not a credential. Requests with an API key, or without a device header,
// fall through to the keyed route below unchanged.
const deviceSubmitLimiter = createRateLimiter({
    windowMs: SECURITY.RATE_LIMITS.SUBMIT.WINDOW_MS,
    max: SECURITY.RATE_LIMITS.SUBMIT.MAX_REQUESTS,
    message: { error: "Too many requests, please try again later." }
});
const DEVICE_ID_PATTERN = /^dev_[0-9a-f]{32}$/;
const VIDEO_ID_PATTERN = /^tt\d{7,10}(:\d{1,3}:\d{1,4})?$/;
const SEGMENT_LABELS = ['Intro', 'Recap', 'Credits', 'Preview', 'Outro'];

// Absence assertions (arm109) share the segment submit doors:
// a POST body of { videoId, absent: true, label } with no times
// asserts that the episode has no segment of that label. The
// assertion lands pending in the moderation queue; it never
// creates a segment. Used by both the device door and the keyed
// door below, with each door's own identity.
async function handleAbsenceSubmission(req, res, userId, eventExtra) {
    const { videoId, label } = req.body || {};
    try {
        const result = await absenceAssertions.submitAbsence({ fullId: videoId, label, userId });
        if (result.conflict) {
            return res.status(409).json({
                message: result.conflict === 'verified-exists'
                    ? "A verified segment already exists for that label"
                    : "An absence assertion for that label is already on file"
            });
        }
        eventsService.recordFromRequest({
            type: 'submit',
            videoId,
            segmentType: result.assertion.label,
            endpoint: '/api/v1/segments',
            ...(eventExtra || {})
        }, req, '/api/v1/segments');
        return res.status(201).json({
            message: "Absence submitted for moderation",
            status: "pending",
            absence: { id: String(result.assertion._id), videoId, label: result.assertion.label, status: "pending" }
        });
    } catch (error) {
        if (error && error.isValidationError) {
            return res.status(400).json({ error: error.message });
        }
        log.error({ err: error }, "Error submitting absence assertion in v1 API");
        return res.status(500).json({ error: "Failed to submit absence assertion" });
    }
}

router.post('/segments', deviceSubmitLimiter, async (req, res, next) => {
    const deviceId = req.headers['x-device-id'];
    if (!deviceId || req.headers['x-api-key']) return next();
    try {
        if (!DEVICE_ID_PATTERN.test(deviceId)) {
            return res.status(400).json({ error: "Malformed device ID" });
        }
        if ((req.body || {}).absent === true) {
            const userId = 'dev:' + crypto.createHash('sha256').update(deviceId).digest('hex').substring(0, 32);
            return handleAbsenceSubmission(req, res, userId, { auth: 'device', client: 'extension' });
        }
        const { videoId, start, end, label } = req.body || {};
        // Phase 0 WS3 (restored in Loop 3 — deploy36 regressed this
        // door to legacy rules): with VALIDATION_V2 on, the shared
        // service validator is the one rulebook — the door uses the
        // shared ID pattern (kitsu included) and passes the label
        // through untouched; unknown labels are rejected by the
        // validator and mapped to 400 below. Flag off: legacy rules.
        const validationV2 = process.env.VALIDATION_V2 === 'true';
        const idPattern = validationV2 ? SEGMENTS.ID_PATTERN : VIDEO_ID_PATTERN;
        if (typeof videoId !== 'string' || !idPattern.test(videoId)) {
            return res.status(400).json({ error: "Invalid videoId" });
        }
        if (typeof start !== 'number' || typeof end !== 'number'
            || !Number.isFinite(start) || !Number.isFinite(end)
            || start < 0 || end <= start || end > 86400) {
            return res.status(400).json({ error: "Invalid segment times" });
        }
        const cleanLabel = validationV2 ? label : (SEGMENT_LABELS.includes(label) ? label : 'Intro');
        const userId = 'dev:' + crypto.createHash('sha256').update(deviceId).digest('hex').substring(0, 32);
        const segment = await skipService.addSkipSegment(videoId, start, end, cleanLabel, userId, false, { sourceDuration: (req.body || {}).sourceDuration });
        if (!segment) {
            return res.status(409).json({ message: "Duplicate or invalid segment" });
        }
        eventsService.recordFromRequest({
            type: 'submit',
            videoId,
            segmentType: segment.label || cleanLabel,
            durationSec: end - start,
            endpoint: '/api/v1/segments',
            auth: 'device',
            client: 'extension'
        }, req, '/api/v1/segments');
        await userService.updateUserStats(userId, { segments: 1 });
        res.status(201).json({ message: "Segment submitted for moderation", status: "pending", segment });
    } catch (error) {
        if (error && error.isValidationError) {
            return res.status(400).json({ error: error.message });
        }
        log.error({ err: error }, "Error submitting device segment in v1 API");
        res.status(500).json({ error: "Failed to submit segment" });
    }
});

// Self-serve write tier (arm107): keys minted from the API console
// carry write:segments like any other key, but a self-serve key's
// submissions are capped per key — 100 per hour and 500 per day by
// default (SUBMIT_WRITE_HOURLY_LIMIT / SUBMIT_WRITE_DAILY_LIMIT) —
// so one account cannot flood the moderation queue. Admin keys are
// already exempt via the limiter default; partner pilot keys
// (userId partner:*) are exempt here because their terms were set
// when the pilot was issued and do not change. The device route
// above is a different door with its own limiter and is unaffected.
const skipSubmitTier = (req) => req.apiKey?.isAdminKey === true
    || /^partner:/.test(String(req.apiKey?.userId || ''));
const submitTierHandler = (req, res) => {
    res.status(429).json({ error: "Too many submissions, please try again later." });
};
const submitHourlyLimiter = createRateLimiter({
    windowMs: 60 * 60 * 1000,
    max: parseInt(process.env.SUBMIT_WRITE_HOURLY_LIMIT) || 100,
    handler: submitTierHandler,
    skip: skipSubmitTier
});
const submitDailyLimiter = createRateLimiter({
    windowMs: 24 * 60 * 60 * 1000,
    max: parseInt(process.env.SUBMIT_WRITE_DAILY_LIMIT) || 500,
    handler: submitTierHandler,
    skip: skipSubmitTier
});

router.post('/segments', apiKeyAuth, apiLimiter, requirePermission('write:segments'), submitHourlyLimiter, submitDailyLimiter, async (req, res) => {
    try {
        if ((req.body || {}).absent === true) {
            const userId = req.apiKey?.userId || req.apiKey?.name || 'api_user';
            return handleAbsenceSubmission(req, res, userId);
        }
        const { videoId, start, end, label, sourceDuration } = req.body || {};

        if (!videoId || typeof start !== 'number' || typeof end !== 'number') {
            return res.status(400).json({ error: "Missing required fields: videoId, start, end" });
        }

        // Same door parity as the device route (Loop 3): with
        // VALIDATION_V2 on, the shared ID pattern applies (kitsu
        // included) and the service validator is the rulebook for
        // labels; flag off, the strict IMDb-only door check applies.
        const validationV2 = process.env.VALIDATION_V2 === 'true';
        const idOk = validationV2
            ? (typeof videoId === 'string' && SEGMENTS.ID_PATTERN.test(videoId))
            : isValidVideoId(videoId);
        if (!idOk) {
            return res.status(400).json({ error: "Invalid videoId" });
        }

        // Number.isFinite matters here: NaN passes a typeof check and
        // every comparison against it is false, so NaN times used to
        // sail past the range check below into the database.
        if (!isValidSegmentTimes(start, end)) {
            return res.status(400).json({ error: "Invalid segment times" });
        }

        if (label !== undefined && (typeof label !== 'string' || label.length > 32)) {
            return res.status(400).json({ error: "Invalid label" });
        }

        const userId = req.apiKey?.userId || req.apiKey?.name || 'api_user';
        const segment = await skipService.addSkipSegment(videoId, start, end, label || 'Intro', userId, false, { sourceDuration });

        if (segment) {
            // Parity with the device route below and /api/submit:
            // the account's submission counter moves on this door
            // too (arm108).
            await userService.updateUserStats(userId, { segments: 1 });
            eventsService.recordFromRequest({
                type: 'submit',
                videoId,
                segmentType: label || 'Intro',
                durationSec: end - start,
                endpoint: '/api/v1/segments'
            }, req, '/api/v1/segments');
            res.status(201).json({ message: "Segment submitted successfully", segment });
        } else {
            res.status(409).json({ message: "Duplicate or invalid segment" });
        }
    } catch (error) {
        if (error && error.isValidationError) {
            return res.status(400).json({ error: error.message });
        }
        log.error({ err: error, body: req.body }, "Error submitting segment in v1 API");
        res.status(500).json({ error: "Failed to submit segment" });
    }
});

/**
 * @swagger
 * /api/v1/stats:
 *   get:
 *     summary: Get global statistics
 *     tags: [Stats]
 *     security:
 *       - ApiKeyAuth: []
 *     responses:
 *       200:
 *         description: Global statistics
 */
router.get('/stats', apiKeyAuth, apiLimiter, requirePermission('read:stats'), async (req, res) => {
    try {
        const count = await skipService.getSegmentCount();
        res.json({ totalSegments: count });
    } catch (error) {
        log.error({ err: error }, "Error fetching stats in v1 API");
        res.status(500).json({ error: "Failed to retrieve statistics" });
    }
});

// ---------------------------------------------------------------------------
// Contribute/review v1 (Loop 12 F05/F13): a per-show episode worklist so
// contributors can see what is missing, a public queue of community
// segments awaiting confirmation, and a ballot endpoint for that queue.
// ---------------------------------------------------------------------------
const catalogService = require('../services/catalog');

const voteLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 60,
    message: { error: "Too many requests, please try again later." }
});

// Anti-mirror meter: keyless reads get a generous daily budget per IP.
// A home media server scanning a large library fits comfortably; a full
// database walk (hundreds of thousands of episode lookups) would need
// ~100+ IPs or ~100 days from one address. Keyed reads skip this cap
// (they have their own, much higher rate limit), which makes a free key
// the pressure valve for heavy legitimate users.
const dailyAnonReadLimiter = createRateLimiter({
    windowMs: 24 * 60 * 60 * 1000,
    max: 6000,
    standardHeaders: false,
    message: { error: "Daily anonymous read limit reached for this network. Reads resume tomorrow, or use a free API key for higher limits." }
});
function dailyAnonReadCap(req, res, next) {
    if (req.apiKey && req.apiKey._id) return next();
    return dailyAnonReadLimiter(req, res, next);
}

// The episodes payload is expensive to build: it reads every
// segment doc the show has (hundreds for a long series) from a
// database whose per-document latency dominates everything else.
// The data changes only when a segment is added, moderated or
// voted on, so the built payload is cached in process: fresh for
// two minutes, then served stale while one background rebuild
// refreshes it. A reader never waits on the rebuild, and repeat
// opens of a show page stop paying the full read at all.
const showEpisodesCache = new Map();
const showEpisodesRefreshing = new Set();
const SHOW_EPISODES_FRESH_MS = 120 * 1000;

async function buildShowEpisodesPayload(imdbId) {
    // Metadata-only catalog read: statuses and timings come from
    // the segment summary (or the live-rows fallback), never from
    // the bake, so the full doc's baked segments are not read.
    const show = await catalogService.getShowMetaByImdbId(imdbId);
    if (!show) return null;
    // Merge the catalog's baked view with the segment store's
    // visible set so each label carries a status: live (a verified
    // segment exists), inReview (only community submissions,
    // awaiting moderation), unverified (segments exist from other
    // sources), or missing. The same fold also yields the
    // skipTimes pick (Player v2, SPEC section 6 addition 2): the
    // serving segment per live label, verified only, most votes
    // wins, mirroring getCurrentSegment.
    //
    // The fold normally comes from the show's baked segment
    // summary, which precomputes exactly these two maps and is
    // kept fresh per episode on every segment write. Reading the
    // live rows instead costs an aggregation over every segment
    // doc the show has (seconds for a long series on this
    // database), so that path remains only as the fallback for
    // shows with no completed summary yet, and taking it kicks
    // off the build so the next open is baked.
    let byEpisode;
    let servingByEpisode;
    let summaryLike;
    const summary = await skipService.getShowSegmentSummary(imdbId);
    if (summary) {
        ({ byEpisode, servingByEpisode } = mapsFromSegmentSummary(imdbId, summary));
        summaryLike = summary;
    } else {
        const rows = await skipService.getShowSegmentRows(imdbId);
        ({ byEpisode, servingByEpisode } = foldShowSegmentRows(rows));
        summaryLike = {
            episodes: summaryEpisodesFromFold(imdbId, byEpisode, servingByEpisode),
            hasSeriesSkip: byEpisode.has(imdbId)
        };
        skipService.buildShowSegmentSummary(imdbId).catch(() => { });
    }
    // The episode list is the plausible union of the catalog's
    // baked episodes and the segment fold's episodes (arm116).
    // Before arm116 the payload listed the catalog doc only,
    // which both rendered implausible keys the bake had picked
    // up (a "Season 46474" block, NaN episodes that scrambled
    // the sort) and silently dropped real episodes the catalog
    // never registered (every season 0 episode, because the old
    // registerShow treated season 0 as absent), so the show
    // page's counts could never match the search coverage,
    // which already unioned the two stores (audit D1 + D2).
    // Season/episode come from the episode KEY, not the stored
    // entry's own fields: the phantom entries carry NaN there.
    const catalogKeys = new Set();
    const shells = [];
    for (const [key, entry] of Object.entries(show.episodes || {})) {
        const parsedKey = parseEpisodeKey(key);
        if (!parsedKey) continue;
        catalogKeys.add(key);
        shells.push({ season: parsedKey.season, episode: parsedKey.episode, entry: entry || {} });
    }
    const foldKeys = new Set();
    for (const map of [byEpisode, servingByEpisode]) {
        for (const videoId of map.keys()) {
            if (videoId === imdbId) continue;
            const parts = String(videoId).split(':');
            if (parts.length < 3 || parts[0] !== imdbId) continue;
            const key = `${parts[1]}:${parts[2]}`;
            if (parseEpisodeKey(key)) foldKeys.add(key);
        }
    }
    for (const key of foldKeys) {
        if (catalogKeys.has(key)) continue;
        const parsedKey = parseEpisodeKey(key);
        let count = 0;
        if (typeof skipService.countVisibleSegmentsForEpisode === 'function') {
            count = await skipService.countVisibleSegmentsForEpisode(`${imdbId}:${key}`);
        }
        shells.push({ season: parsedKey.season, episode: parsedKey.episode, entry: { count, segments: [] } });
    }
    const episodes = shells
        .map(({ season, episode, entry: e }) => {
            const baked = new Set((e.segments || []).map(s => s.label).filter(Boolean));
            const liveMap = byEpisode.get(`${imdbId}:${season}:${episode}`) || new Map();
            const live = [];
            const inReview = [];
            const unverified = [];
            const missing = [];
            for (const label of SEGMENT_LABELS) {
                const st = liveMap.get(label);
                if (st && st.verified) live.push(label);
                else if (st && st.community) inReview.push(label);
                else if ((st && st.any) || baked.has(label)) unverified.push(label);
                else missing.push(label);
            }
            const serving = servingByEpisode.get(`${imdbId}:${season}:${episode}`) || new Map();
            const skipTimes = {};
            for (const label of live) {
                const best = serving.get(label);
                if (best) skipTimes[label] = { start: best.start, end: best.end };
            }
            return {
                season,
                episode,
                segmentCount: e.count || 0,
                labels: [...live, ...inReview, ...unverified],
                live,
                inReview,
                unverified,
                missing,
                skipTimes
            };
        })
        .sort((a, b) => (a.season - b.season) || (a.episode - b.episode));
    // Confirmed-none flags (arm109): an episode with a
    // moderator-approved absence assertion for a label carries
    // `absent: { <label>: true }` for that label and the label
    // leaves the missing list (it is not missing, it is confirmed
    // absent). The fold's verified labels win: an assertion never
    // displays for a label with a verified segment. Episodes with
    // no approved assertions get no `absent` field at all, so the
    // payload is unchanged for them. A failure here must never
    // break the payload, so it is guarded end to end.
    try {
        const absenceByEpisode = await absenceAssertions.getApprovedAbsenceLabelsByEpisode(imdbId);
        if (absenceByEpisode && absenceByEpisode.size > 0) {
            for (const ep of episodes) {
                const labels = absenceByEpisode.get(`${imdbId}:${ep.season}:${ep.episode}`);
                if (!labels) continue;
                const absent = {};
                for (const label of labels) {
                    if (ep.live.includes(label)) continue;
                    absent[label] = true;
                }
                if (Object.keys(absent).length > 0) {
                    ep.absent = absent;
                    ep.missing = ep.missing.filter(l => !absent[l]);
                }
            }
        }
    } catch { /* absence flags decorate the payload; they never gate it */ }
    // The payload's totals come from the ONE shared coverage
    // derivation (arm116, utils/coverage) over the same two
    // stores this payload was just built from, and the full
    // derivation rides along as an additive field, so the show
    // page header, the modal, search, and the catalog all quote
    // the same computation. (The stored totalSegments this used
    // to echo was an episode-entry count mislabeled as a
    // segment total.)
    const coverage = computeCoverage(show.episodes, summaryLike);
    return {
        imdbId,
        title: show.title || null,
        year: show.year || null,
        // Same derivation as the search serializer: episodes
        // present means series, whatever the stored stamp says.
        type: episodes.length > 0 ? 'series' : show.type === 'show' ? 'series' : show.type || null,
        totalSegments: coverage.totalSegments,
        coverage: {
            episodesTracked: coverage.episodesTracked,
            episodesWithTimings: coverage.episodesWithTimings,
            seasonsCovered: coverage.seasonsCovered,
            totalSegments: coverage.totalSegments
        },
        episodes
    };
}

router.get('/shows/:imdbId/episodes', publicReadAuth, readRateLimiter, dailyAnonReadCap, requirePermission('read:segments'), async (req, res) => {
    try {
        const imdbId = String(req.params.imdbId || '').toLowerCase();
        if (!/^tt\d+$/.test(imdbId)) {
            return res.status(400).json({ error: 'Invalid IMDb ID' });
        }
        const hit = showEpisodesCache.get(imdbId);
        if (hit && Date.now() - hit.at < SHOW_EPISODES_FRESH_MS) {
            return res.json(hit.payload);
        }
        if (hit) {
            // Stale: answer with what we have and refresh once in
            // the background; the next reader gets the new build.
            res.json(hit.payload);
            if (!showEpisodesRefreshing.has(imdbId)) {
                showEpisodesRefreshing.add(imdbId);
                buildShowEpisodesPayload(imdbId)
                    .then(payload => {
                        if (payload) showEpisodesCache.set(imdbId, { at: Date.now(), payload });
                    })
                    .catch(() => { /* the stale copy stays until the next read retries */ })
                    .finally(() => showEpisodesRefreshing.delete(imdbId));
            }
            return;
        }
        const payload = await buildShowEpisodesPayload(imdbId);
        if (!payload) {
            return res.status(404).json({ error: 'Show not in the catalog yet' });
        }
        showEpisodesCache.set(imdbId, { at: Date.now(), payload });
        return res.json(payload);
    } catch (error) {
        log.error({ err: error }, "Error fetching show worklist in v1 API");
        res.status(500).json({ error: "Failed to retrieve episode worklist" });
    }
});

// Coverage-only read (arm117): the four shared coverage figures
// for one show, without the episodes payload. The catalog
// quick-look needs the counts the show page header and search
// quote, and the full episodes payload is a poor way to fetch
// four numbers (about 693 KB for One Piece, nearly all of it the
// episode list the quick-look no longer renders). The figures
// come from skipService.getShowCoverageFull, the same assembly
// over the same two baked stores feeding the same derivation
// (utils/coverage) as the episodes payload, so the surfaces
// agree by construction. 404 mirrors the episodes route: a show
// neither baked store knows is not in the catalog yet.
router.get('/shows/:imdbId/coverage', publicReadAuth, readRateLimiter, dailyAnonReadCap, requirePermission('read:segments'), async (req, res) => {
    try {
        const imdbId = String(req.params.imdbId || '').toLowerCase();
        if (!/^tt\d+$/.test(imdbId)) {
            return res.status(400).json({ error: 'Invalid IMDb ID' });
        }
        const coverage = await skipService.getShowCoverageFull(imdbId);
        if (!coverage) {
            return res.status(404).json({ error: 'Show not in the catalog yet' });
        }
        return res.json({ imdbId, coverage });
    } catch (error) {
        log.error({ err: error }, "Error fetching show coverage in v1 API");
        res.status(500).json({ error: "Failed to retrieve show coverage" });
    }
});

// Boot-time prewarm hook (services/prewarm): run the episodes
// route's own cold path for one show, in-process, so its first
// real reader lands on the SWR cache instead of paying the
// payload build. This is the route's cache-miss branch verbatim
// (build, then cache); a fresh hit is left alone. Returns true
// when the show is cached afterwards.
async function warmShowEpisodesCache(imdbId) {
    const hit = showEpisodesCache.get(imdbId);
    if (hit && Date.now() - hit.at < SHOW_EPISODES_FRESH_MS) return true;
    const payload = await buildShowEpisodesPayload(imdbId);
    if (payload) {
        showEpisodesCache.set(imdbId, { at: Date.now(), payload });
    }
    return !!payload;
}
router.warmShowEpisodesCache = warmShowEpisodesCache;

// Universal show identity (arm110): the data behind the public
// /show/<id> pages. Answers for any IMDb, TMDB, or TVDB show ID:
// the show's canonical ID, every known ID form, title, year, and
// whether IntroHater carries it. The universe behind it is the
// Wikidata cross-reference set (services/show-universe), so a
// show we carry no segments for still resolves; a show no source
// knows answers 404 like any unknown ID.
router.get('/universe/:id', publicReadAuth, readRateLimiter, dailyAnonReadCap, requirePermission('read:segments'), async (req, res) => {
    try {
        const identity = await showPage.resolveShowIdentity(req.params.id);
        if (identity.status === 'invalid') {
            return res.status(400).json({ error: 'Invalid show ID' });
        }
        if (identity.status === 'notfound') {
            return res.status(404).json({ error: 'Show not found' });
        }
        const { status, ...body } = identity;
        return res.json(body);
    } catch (error) {
        log.error({ err: error }, "Error resolving show identity in v1 API");
        res.status(500).json({ error: "Failed to resolve show" });
    }
});

/**
 * @swagger
 * /api/v1/search:
 *   get:
 *     summary: Search the IntroHater catalog
 *     description: >
 *       Player-shaped search over the IntroHater catalog only. Unlike
 *       the unversioned /api/search, no external metadata provider is
 *       merged in, so every hit is our own catalog data. A bare IMDb
 *       ID matches exactly; anything else matches titles prefix-first,
 *       then by substring. Each result carries a coverage object
 *       computed from our segment data. A TMDB or TVDB ID (prefixed,
 *       or a bare number) also resolves a show the universe knows
 *       but the catalog does not carry yet: zero coverage, `imdbId`
 *       null when the show has no IMDb ID, and an `id` field with
 *       the canonical provider ID its show page answers to.
 *     tags: [Catalog]
 *     security: []
 *     parameters:
 *       - in: query
 *         name: q
 *         required: true
 *         schema: { type: string }
 *         description: Title text or an IMDb ID (e.g. tt0903747)
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20 }
 *         description: Maximum results to return
 *     responses:
 *       200:
 *         description: Matching catalog entries with coverage
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: API key lacks the read:segments permission
 */
router.get('/search', publicReadAuth, readRateLimiter, dailyAnonReadCap, requirePermission('read:segments'), async (req, res) => {
    try {
        const q = String(req.query.q || '').trim();
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
        if (!q) {
            return res.json({ results: [] });
        }
        const docs = await catalogService.searchCatalogTitles(q, limit);
        const results = await Promise.all(docs.map(async doc => {
            let coverage = { episodesWithSkips: 0, episodesTracked: 0, seasonsCovered: 0 };
            try {
                if (doc.imdbId) coverage = await skipService.getShowCoverage(doc.imdbId);
            } catch { /* coverage is decoration; never fail a search on it */ }
            // Stored type is unreliable history (first-touch
            // stamping called series 'movie'); episodes tracked is
            // the ground truth, and the legacy 'show' spelling
            // normalizes to 'series'.
            const hasEpisodes = Object.keys(doc.episodes || {}).length > 0 || coverage.episodesTracked > 0;
            const type = hasEpisodes ? 'series' : doc.type === 'show' ? 'series' : doc.type || null;
            return {
                // A universe-only hit (arm122, M1) can be TMDB- or
                // TVDB-only: imdbId is null then, and `id` carries
                // the canonical ID its show page answers to. When
                // the show has an IMDb ID, that ID is the identity
                // and no second field is added.
                ...(doc.canonicalId && doc.canonicalId !== doc.imdbId ? { id: doc.canonicalId } : {}),
                imdbId: doc.imdbId,
                title: doc.title || null,
                year: doc.year || null,
                type,
                poster: doc.poster || null,
                coverage
            };
        }));
        res.json({ results });
    } catch (error) {
        log.error({ err: error }, "Error searching catalog in v1 API");
        res.status(500).json({ error: "Failed to search catalog" });
    }
});

/**
 * @swagger
 * /api/v1/segments/{imdbId}/{season}:
 *   get:
 *     summary: Get every serving segment for one season
 *     description: >
 *       All serving segments for one season of a show in a single
 *       response, grouped by episode number, then by label. Each
 *       segment has the same shape as GET /api/v1/segments/{videoId},
 *       including referenceDuration and durationObservations.
 *       Episodes with no serving segments are omitted. This reads the
 *       local served set only: unlike the per-episode route it never
 *       fans out into the external fallback chain, so a season read
 *       costs one pass over data already in the store.
 *     tags: [Segments]
 *     security: []
 *     parameters:
 *       - in: path
 *         name: imdbId
 *         required: true
 *         schema: { type: string }
 *         description: The show's IMDb ID (e.g. tt0903747)
 *       - in: path
 *         name: season
 *         required: true
 *         schema: { type: integer }
 *         description: Season number (0 is specials)
 *     responses:
 *       200:
 *         description: The season's segments grouped by episode and label
 *       400:
 *         description: Invalid IMDb ID or season
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: API key lacks the read:segments permission
 */
router.get('/segments/:imdbId/:season', publicReadAuth, readRateLimiter, dailyAnonReadCap, requirePermission('read:segments'), async (req, res) => {
    try {
        const imdbId = String(req.params.imdbId || '').toLowerCase();
        if (!/^tt\d+$/.test(imdbId)) {
            return res.status(400).json({ error: 'Invalid IMDb ID' });
        }
        if (!/^\d{1,3}$/.test(String(req.params.season || ''))) {
            return res.status(400).json({ error: 'Invalid season' });
        }
        const season = parseInt(req.params.season, 10);
        // Candidate episodes: the union of the catalog's tracked
        // episodes for this season and the episodes present in the
        // segment store (either side can know an episode the other
        // has not caught up with yet). The store side used to read
        // every segment doc of the whole show just to learn this
        // season's episode numbers; it now reads only this season's
        // docs.
        const episodeNumbers = new Set();
        // The catalog slice and summary are independent. Preserve each
        // fallback separately, including undefined on a failed slice.
        const [sliceRead, summaryRead] = await Promise.allSettled([
            Promise.resolve().then(() => catalogService.getShowSeasonByImdbId(imdbId, season)),
            Promise.resolve().then(() => skipService.getShowSegmentSummary(imdbId))
        ]);
        const seasonShow = sliceRead.status === 'fulfilled' ? sliceRead.value : undefined;
        try {
            // Season-sliced catalog read: only this season's
            // episode entries cross the wire. The enumeration
            // below applies the same season test to the sliced
            // keys the full doc would have produced, so the
            // candidate set (and therefore the response) is
            // unchanged; only the bytes moved are fewer. The
            // doc itself is kept: the batched read below serves
            // the bake from these same entries.
            for (const key of Object.keys((seasonShow && seasonShow.episodes) || {})) {
                const [s, e] = key.split(':').map(Number);
                if (s === season && Number.isInteger(e)) episodeNumbers.add(e);
            }
        } catch { /* the segment store below is the second source */ }
        // The store side of the enumeration normally comes from
        // the baked segment summary: its episode keys are exactly
        // the episodes holding a visible segment, which is all
        // this enumeration can contribute (an episode with no
        // visible segment shapes to nothing below). Two cases
        // keep the live store scan: no completed summary yet
        // (taking the scan also kicks off the build), and shows
        // with series-wide skips, whose bare-doc segments serve
        // into episodes the summary does not list on their own.
        let enumerated = false;
        try {
            const summary = summaryRead.status === 'fulfilled' ? summaryRead.value : null;
            if (summary && !summary.hasSeriesSkip) {
                for (const key of Object.keys(summary.episodes || {})) {
                    const [s, e] = key.split(':').map(Number);
                    if (s === season && Number.isInteger(e) &&
                        Object.keys(summary.episodes[key] || {}).length > 0) {
                        episodeNumbers.add(e);
                    }
                }
                enumerated = true;
            } else if (!summary && summaryRead.status === 'fulfilled') {
                skipService.buildShowSegmentSummary(imdbId).catch(() => { });
            }
        } catch { /* the live scan below is the fallback */ }
        if (!enumerated) {
            try {
                const storeEpisodes = await skipService.getSeasonStoreEpisodes(imdbId, season);
                for (const e of storeEpisodes) episodeNumbers.add(e);
            } catch { /* the catalog list above is the first source */ }
        }
        const sortedEpisodes = [...episodeNumbers].sort((a, b) => a - b);
        // One batched median read for the whole season instead of
        // a round trip per episode.
        // Both reads depend only on the sorted union. Join before
        // shaping so an unavailable median never loses segments.
        const [medianRead, batchRead] = await Promise.allSettled([
            Promise.resolve().then(() => durationObs.getMedianDurations(sortedEpisodes.map(ep => `${imdbId}:${season}:${ep}`))),
            Promise.resolve().then(() => skipService.getSeasonSegmentsBatched(imdbId, season, sortedEpisodes, seasonShow))
        ]);
        const medians = medianRead.status === 'fulfilled' ? medianRead.value : new Map();
        const batched = batchRead.status === 'fulfilled' ? batchRead.value : null;
        const built = new Map();
        const shapeEpisode = (ep, raw) => {
            if (!raw.length) return;
            const videoId = `${imdbId}:${season}:${ep}`;
            const durationMedian = medians.get(videoId) ?? null;
            const byLabel = {};
            for (const seg of raw) {
                const { source: _source, contributors: _contributors, ...rest } = seg;
                const shaped = {
                    ...rest,
                    referenceDuration: (typeof rest.sourceDuration === 'number' && Number.isFinite(rest.sourceDuration)) ? rest.sourceDuration : null,
                    durationObservations: durationMedian
                };
                const label = shaped.label || 'Intro';
                if (!byLabel[label]) byLabel[label] = [];
                byLabel[label].push(shaped);
            }
            if (Object.keys(byLabel).length) built.set(ep, byLabel);
        };
        // Batched season read first: the season's stored docs in
        // one range read plus the slice above, with getSegments'
        // own per-episode computation run in memory (see
        // skipService.getSeasonSegmentsBatched). It returns
        // null whenever it cannot vouch for the season, and the
        // route then takes the per-episode fan-out below, so a
        // batch failure can never serve less than today.
        if (batched) {
            for (const ep of sortedEpisodes) {
                shapeEpisode(ep, batched.get(ep) || []);
            }
        } else {
            // Bounded fan-out: the per-episode reads are
            // independent, so run a few at a time instead of one
            // after another.
            const queue = [...sortedEpisodes];
            const workers = Array.from({ length: Math.min(6, queue.length) }, async () => {
                for (;;) {
                    const ep = queue.shift();
                    if (ep === undefined) return;
                    const videoId = `${imdbId}:${season}:${ep}`;
                    const raw = await skipService.getSegments(videoId) || [];
                    shapeEpisode(ep, raw);
                }
            });
            await Promise.all(workers);
        }
        const episodes = {};
        for (const ep of sortedEpisodes) {
            if (built.has(ep)) episodes[String(ep)] = built.get(ep);
        }
        res.json({ imdbId, season, episodes });
    } catch (error) {
        log.error({ err: error }, "Error fetching season segments in v1 API");
        res.status(500).json({ error: "Failed to retrieve season segments" });
    }
});

router.get('/review/queue', publicReadAuth, readRateLimiter, requirePermission('read:segments'), async (req, res) => {
    try {
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
        const queue = await skipService.getReviewQueue(limit);
        const enriched = await Promise.all(queue.map(async item => {
            const imdbId = (item.videoId || '').split(':')[0];
            let title = null;
            try {
                const show = await catalogService.getShowByImdbId(imdbId);
                title = show ? (show.title || null) : null;
            } catch { /* title is decoration; never fail the queue on it */ }
            return { ...item, title };
        }));
        res.json({ queue: enriched });
    } catch (error) {
        log.error({ err: error }, "Error fetching review queue in v1 API");
        res.status(500).json({ error: "Failed to retrieve review queue" });
    }
});

// Grouped review: candidates for the same episode + label side by side,
// so a reviewer compares timings on one timeline and picks the right
// one (the side-by-side review). scaleEnd is the timeline width in
// seconds (the longest candidate end, padded).
router.get('/review/groups', publicReadAuth, readRateLimiter, requirePermission('read:segments'), async (req, res) => {
    try {
        const limit = Math.min(60, Math.max(1, parseInt(req.query.limit) || 30));
        const groups = await skipService.getReviewGroups(limit);
        const enriched = await Promise.all(groups.map(async g => {
            const imdbId = (g.videoId || '').split(':')[0];
            let title = null;
            try {
                const show = await catalogService.getShowByImdbId(imdbId);
                title = show ? (show.title || null) : null;
            } catch { /* decoration only */ }
            const candidates = [...(g.candidates || [])].sort((a, b) => (b.votes || 0) - (a.votes || 0));
            const maxEnd = candidates.reduce((m, c) => Math.max(m, c.end || 0), 0);
            // The timing currently serving for this slot (verified), so a
            // reviewer compares the submission against reality, not air.
            let current = null;
            try {
                current = await skipService.getCurrentSegment(g.videoId, g.label);
            } catch { /* current is context; never fail the group on it */ }
            const scaleBase = Math.max(maxEnd, current ? current.end : 0);
            return { ...g, title, candidates, current, scaleEnd: Math.max(60, Math.ceil(scaleBase * 1.1)) };
        }));
        res.json({ groups: enriched });
    } catch (error) {
        log.error({ err: error }, "Error fetching review groups in v1 API");
        res.status(500).json({ error: "Failed to retrieve review groups" });
    }
});

router.post('/segments/:videoId/vote', voteLimiter, async (req, res) => {
    try {
        // Voting is a signed-in community action (owner decision,
        // Dec 30, 2026): the review queue stays readable signed out,
        // but a ballot needs an account session, so anonymous
        // attempts get a clean 401 here instead of reaching the
        // write path. (Before this gate the route carried no auth
        // check at all; anonymous ballots were attempted anonymously
        // and keyed to a hash of the caller IP and agent.)
        if (!req.oidc || typeof req.oidc.isAuthenticated !== 'function' || !req.oidc.isAuthenticated()) {
            return res.status(401).json({ error: 'Sign in to vote' });
        }
        const videoId = req.params.videoId;
        if (!isValidVideoId(videoId)) {
            return res.status(400).json({ error: 'Invalid video ID' });
        }
        const { start, end, label, vote } = req.body || {};
        if (!SEGMENT_LABELS.includes(label)) {
            return res.status(400).json({ error: 'Invalid segment label' });
        }
        if (!isValidSegmentTimes(start, end)) {
            return res.status(400).json({ error: 'Invalid segment times' });
        }
        if (vote !== 1 && vote !== -1) {
            return res.status(400).json({ error: 'Vote must be 1 or -1' });
        }
        // One ballot per visitor per segment: the voter key is a hash of
        // the caller IP and agent, never stored raw.
        const voterKey = crypto.createHash('sha256')
            .update(`${req.ip || ''}|${req.headers['user-agent'] || ''}`)
            .digest('hex').slice(0, 32);
        const result = await skipService.voteSegment(videoId, { start: Number(start), end: Number(end), label }, voterKey, vote);
        if (!result) {
            return res.status(404).json({ error: 'Segment not found' });
        }
        eventsService.recordFromRequest({
            type: 'vote',
            vote: vote === 1 ? 'confirm' : 'reject',
            videoId,
            endpoint: '/api/v1/segments/:videoId/vote'
        }, req, '/api/v1/segments/:videoId/vote');
        res.json({ success: true, votes: result.votes, verified: result.verified });
    } catch (error) {
        log.error({ err: error }, "Error recording review vote in v1 API");
        res.status(500).json({ error: "Failed to record vote" });
    }
});

module.exports = router;
