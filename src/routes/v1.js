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

// Dec 26, 2026: Jellyfin media servers scan whole libraries (one
// lookup per episode) and tripped the 300/15min public budget mid-scan,
// then retried into ~21k 429 bursts. Keyless Jellyfin reads get a
// larger per-IP burst budget: default 2000/15min, tunable via
// JELLYFIN_READ_RATE_LIMIT. The daily per-IP anonymous cap
// (dailyAnonReadCap, 6000/day) still applies downstream on the read
// routes, so total extraction volume stays bounded; the client
// identity is self-declared (x-ih-client header, then user-agent), so
// this grants burst speed only, never more daily volume.
const jellyfinReadLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: parseInt(process.env.JELLYFIN_READ_RATE_LIMIT) || 2000,
    message: { error: "Too many requests, please try again later." }
});

// Dispatch on the identity publicReadAuth resolved: a real API key
// (its _id is set) uses the keyed budget; a keyless Jellyfin client
// uses the Jellyfin burst budget; the anonymous public identity
// (_id null) otherwise uses the per-IP public budget.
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
 *         description: The IMDB ID or Kitsu ID of the video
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
router.get('/segments/:videoId', publicReadAuth, readRateLimiter, dailyAnonReadCap, requirePermission('read:segments'), async (req, res) => {
    try {
        const { videoId } = req.params;
        if (!isValidReadId(videoId)) {
            return res.status(400).json({ error: "Invalid videoId" });
        }
        const startedAt = Date.now();
        const rawSegments = await skipService.getSegmentsWithFallback(videoId) || [];
        // Lookup event recording (restored in Loop 3 — the deploy36
        // rebuild dropped every recording call from this file).
        eventsService.recordFromRequest({
            type: 'lookup',
            videoId,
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
                durationObs.recordObservation(videoId, durationHeader, clientLabel);
            }
        }
        const segments = rawSegments.map(({ source: _source, contributors: _contributors, ...rest }) => rest);
        const lastModified = (segments || []).reduce((max, s) => {
            const t = s.createdAt ? new Date(s.createdAt) : null;
            return t && (!max || t > max) ? t : max;
        }, null);
        sendJsonWithETag(req, res, segments, lastModified);
    } catch (error) {
        log.error({ err: error, videoId: req.params.videoId }, "Error fetching segments in v1 API");
        res.status(500).json({ error: "Failed to retrieve segments" });
    }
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
 *         description: IntroHater video ID (IMDb episode ID, e.g. tt0903747:1:1)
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
        const videoID = req.query.videoID;
        if (!videoID) {
            return res.status(400).json({ error: "Query parameter 'videoID' is required" });
        }
        if (!isValidReadId(videoID)) {
            return res.status(400).json({ error: "Invalid videoID" });
        }
        const startedAt = Date.now();
        const segments = await skipService.getSegmentsWithFallback(videoID);
        const result = toSponsorBlockResponse(segments, videoID, req.query);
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
 * /api/v1/segments:
 *   post:
 *     summary: Submit a new skip segment
 *     tags: [Segments]
 *     security:
 *       - ApiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [videoId, start, end]
 *             properties:
 *               videoId:
 *                 type: string
 *               start:
 *                 type: number
 *               end:
 *                 type: number
 *               label:
 *                 type: string
 *                 default: Intro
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

router.post('/segments', deviceSubmitLimiter, async (req, res, next) => {
    const deviceId = req.headers['x-device-id'];
    if (!deviceId || req.headers['x-api-key']) return next();
    try {
        if (!DEVICE_ID_PATTERN.test(deviceId)) {
            return res.status(400).json({ error: "Malformed device ID" });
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

router.post('/segments', apiKeyAuth, apiLimiter, requirePermission('write:segments'), async (req, res) => {
    try {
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
    message: { error: "Daily anonymous read limit reached for this network. Reads resume tomorrow, or use a free API key for higher limits." }
});
function dailyAnonReadCap(req, res, next) {
    if (req.apiKey && req.apiKey._id) return next();
    return dailyAnonReadLimiter(req, res, next);
}

router.get('/shows/:imdbId/episodes', publicReadAuth, readRateLimiter, dailyAnonReadCap, requirePermission('read:segments'), async (req, res) => {
    try {
        const imdbId = String(req.params.imdbId || '').toLowerCase();
        if (!/^tt\d+$/.test(imdbId)) {
            return res.status(400).json({ error: 'Invalid IMDb ID' });
        }
        const show = await catalogService.getShowByImdbId(imdbId);
        if (!show) {
            return res.status(404).json({ error: 'Show not in the catalog yet' });
        }
        // Merge the catalog's baked view with the live segment store so
        // each label carries a status: live (a verified segment exists),
        // inReview (only community submissions, awaiting moderation),
        // unverified (segments exist from other sources), or missing.
        const segs = await skipService.getSegmentsForShow(imdbId);
        const byEpisode = new Map();
        for (const s of segs) {
            if (!byEpisode.has(s.videoId)) byEpisode.set(s.videoId, new Map());
            const m = byEpisode.get(s.videoId);
            const cur = m.get(s.label) || { verified: false, community: false, any: false };
            cur.any = true;
            if (s.verified) cur.verified = true;
            if (s.source === 'user' || s.source === 'device' || s.source === 'community' || s.source == null) cur.community = true;
            m.set(s.label, cur);
        }
        const episodes = Object.values(show.episodes || {})
            .map(e => {
                const baked = new Set((e.segments || []).map(s => s.label).filter(Boolean));
                const liveMap = byEpisode.get(`${imdbId}:${e.season}:${e.episode}`) || new Map();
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
                return {
                    season: e.season,
                    episode: e.episode,
                    segmentCount: e.count || 0,
                    labels: [...live, ...inReview, ...unverified],
                    live,
                    inReview,
                    unverified,
                    missing
                };
            })
            .sort((a, b) => (a.season - b.season) || (a.episode - b.episode));
        res.json({
            imdbId,
            title: show.title || null,
            year: show.year || null,
            totalSegments: show.totalSegments || 0,
            episodes
        });
    } catch (error) {
        log.error({ err: error }, "Error fetching show worklist in v1 API");
        res.status(500).json({ error: "Failed to retrieve episode worklist" });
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
// one (the external-source-b-style review). scaleEnd is the timeline width in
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
