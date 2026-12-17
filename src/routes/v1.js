const express = require('express');
const router = express.Router();
const skipService = require('../services/skip-service');
const { apiKeyAuth, publicReadAuth, createRateLimiter, requirePermission } = require('../middleware/apiAuth');
const { sendJsonWithETag } = require('../utils/http-cache');
const { toSponsorBlockResponse } = require('../utils/sponsorblock');
const log = require('../utils/logger').api;

// OpenAPI components (security schemes, schemas) live in
// src/config/swagger-config.js — the single source. This file only
// carries per-route @swagger annotations.

// Rate limiting for public API — applied per route (not router-wide) so
// the sync endpoints below can carry their own, larger budget (B-8).
const apiLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 100, // limit each key to 100 requests per window
    message: { error: "Too many requests, please try again later." }
});

// Sync clients page through the whole store; 100/15min made a full sync
// take hours. Default 600/15min per key, tunable via API_SYNC_RATE_LIMIT.
const syncLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: parseInt(process.env.API_SYNC_RATE_LIMIT) || 600,
    message: { error: "Too many sync requests, please try again later." }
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

// Authentication is per-route (Phase 0): the two read routes use
// publicReadAuth (keyless when PUBLIC_READ_ENABLED=true, apiKeyAuth
// otherwise); every other route keeps apiKeyAuth in its chain, so
// writes, bulk sync, and stats still require a key exactly as before.

/**
 * @swagger
 * /api/v1/segments/export:
 *   get:
 *     summary: Bulk export of all skip segments (paginated)
 *     description: >
 *       Returns the full segment store as a flat list sorted by
 *       (videoId, start), for external players/services building a local
 *       copy. Page with `limit` (default 1000, max 5000) and `cursor`
 *       (the `nextCursor` value from the previous response; omit for the
 *       first page). Contributor identities are not included.
 *     tags: [Segments]
 *     security:
 *       - ApiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 1000, maximum: 5000 }
 *       - in: query
 *         name: cursor
 *         schema: { type: integer, default: 0 }
 *         description: Offset into the sorted export list
 *     responses:
 *       200:
 *         description: One page of the export
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 generatedAt: { type: string, format: date-time }
 *                 total: { type: integer }
 *                 count: { type: integer }
 *                 nextCursor: { type: integer, nullable: true }
 *                 segments:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Segment'
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: API key lacks the read:segments permission
 */
router.get('/segments/export', apiKeyAuth, syncLimiter, requirePermission('read:segments'), async (req, res) => {
    try {
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 1000, 1), 5000);
        const cursor = Math.max(parseInt(req.query.cursor) || 0, 0);
        const all = await skipService.getAllSegmentsFlat();
        const page = all.slice(cursor, cursor + limit);
        const nextCursor = cursor + limit < all.length ? cursor + limit : null;
        const payload = {
            generatedAt: new Date().toISOString(),
            total: all.length,
            count: page.length,
            nextCursor,
            segments: page
        };
        sendJsonWithETag(req, res, payload, null, JSON.stringify({ total: payload.total, nextCursor, segments: page }));
    } catch (error) {
        log.error({ err: error }, "Error exporting segments in v1 API");
        res.status(500).json({ error: "Failed to export segments" });
    }
});

/**
 * @swagger
 * /api/v1/segments/changes:
 *   get:
 *     summary: Delta sync — segments created since a timestamp
 *     description: >
 *       Returns segments whose creation time is at or after `since`
 *       (ISO 8601), in the same flat shape as the bulk export. Segments
 *       carry no per-segment updatedAt, so edits/votes on older segments
 *       are not reflected here; reconcile periodically with the full
 *       export. Supports the same limit/cursor pagination as the export.
 *     tags: [Segments]
 *     security:
 *       - ApiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: since
 *         required: true
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 1000, maximum: 5000 }
 *       - in: query
 *         name: cursor
 *         schema: { type: integer, default: 0 }
 *     responses:
 *       200:
 *         description: Segments created since the given time
 *       400:
 *         description: Missing or invalid `since` parameter
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: API key lacks the read:segments permission
 */
router.get('/segments/changes', apiKeyAuth, syncLimiter, requirePermission('read:segments'), async (req, res) => {
    try {
        const since = req.query.since ? new Date(req.query.since) : null;
        if (!since || isNaN(since)) {
            return res.status(400).json({ error: "Query parameter 'since' (ISO 8601 timestamp) is required" });
        }
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 1000, 1), 5000);
        const cursor = Math.max(parseInt(req.query.cursor) || 0, 0);
        const changed = await skipService.getSegmentsSince(since);
        const page = changed.slice(cursor, cursor + limit);
        const nextCursor = cursor + limit < changed.length ? cursor + limit : null;
        const payload = {
            generatedAt: new Date().toISOString(),
            since: since.toISOString(),
            total: changed.length,
            count: page.length,
            nextCursor,
            segments: page
        };
        sendJsonWithETag(req, res, payload, null, JSON.stringify({ since: payload.since, total: payload.total, nextCursor, segments: page }));
    } catch (error) {
        log.error({ err: error }, "Error fetching segment changes in v1 API");
        res.status(500).json({ error: "Failed to retrieve segment changes" });
    }
});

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
router.get('/segments/:videoId', publicReadAuth, publicReadLimiter, requirePermission('read:segments'), async (req, res) => {
    try {
        const { videoId } = req.params;
        const segments = (await skipService.getSegments(videoId) || []).map(({ source: _source, contributors: _contributors, ...rest }) => rest);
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
router.get('/skipSegments', publicReadAuth, publicReadLimiter, requirePermission('read:segments'), async (req, res) => {
    try {
        const videoID = req.query.videoID;
        if (!videoID) {
            return res.status(400).json({ error: "Query parameter 'videoID' is required" });
        }
        const segments = await skipService.getSegments(videoID);
        const result = toSponsorBlockResponse(segments, videoID, req.query);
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
router.post('/segments', apiKeyAuth, apiLimiter, requirePermission('write:segments'), async (req, res) => {
    try {
        const { videoId, start, end, label } = req.body;

        if (!videoId || typeof start !== 'number' || typeof end !== 'number') {
            return res.status(400).json({ error: "Missing required fields: videoId, start, end" });
        }

        if (start < 0 || end <= start) {
            return res.status(400).json({ error: "Invalid segment times" });
        }

        const userId = req.apiKey?.userId || req.apiKey?.name || 'api_user';
        const segment = await skipService.addSkipSegment(videoId, start, end, label || 'Intro', userId);

        if (segment) {
            res.status(201).json({ message: "Segment submitted successfully", segment });
        } else {
            res.status(409).json({ message: "Duplicate or invalid segment" });
        }
    } catch (error) {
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

module.exports = router;
