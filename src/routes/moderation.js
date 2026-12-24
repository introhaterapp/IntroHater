const express = require('express');
const router = express.Router();
const axios = require('axios');
const rateLimit = require('express-rate-limit');

const skipService = require('../services/skip-service');
const analyticsService = require('../services/analytics');
const harvestGuard = require('../services/harvest-guard');
const cacheService = require('../services/cache-service');
const { SECURITY } = require('../config/constants');
const { isValidVideoId, isIntInRange } = require('../utils/validate');

const MODERATION_ACTIONS = ['approve', 'delete'];
const BANNER_LEVELS = ['info', 'warning', 'error', 'success'];
const {
    isAdminPasswordValid,
    isAdminRequest,
    requireAdminSession,
    setAdminSessionCookie,
    clearAdminSessionCookie,
} = require('../middleware/adminAuth');

// Arch plan item 5: admin auth is session-based. The password is
// exchanged ONCE at POST /api/admin/login for a signed httpOnly
// session cookie (see src/middleware/adminAuth.js); no other admin
// route reads a password from the request body anymore, and requests
// that still send one are rejected like any other unauthenticated
// call. Login attempts get a dedicated strict limiter — before this
// pass the admin surface sat only under the global 5000/hr limit.
const adminLoginLimiter = rateLimit({
    windowMs: parseInt(process.env.ADMIN_LOGIN_WINDOW_MS, 10) || SECURITY.RATE_LIMITS.ADMIN_LOGIN.WINDOW_MS,
    max: parseInt(process.env.ADMIN_LOGIN_MAX, 10) || SECURITY.RATE_LIMITS.ADMIN_LOGIN.MAX_REQUESTS,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many login attempts, please try again later.' }
});

/**
 * @swagger
 * /api/admin/login:
 *   post:
 *     summary: Exchange the admin password for a session cookie
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [password]
 *             properties:
 *               password:
 *                 type: string
 *                 description: The server ADMIN_PASSWORD. Sent only to this endpoint; the response sets a signed httpOnly session cookie used by all other admin routes.
 *     responses:
 *       200:
 *         description: Session cookie set (ih_admin_session, httpOnly, SameSite=Lax, 8h)
 *       401:
 *         description: Wrong admin password
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       429:
 *         description: Too many login attempts
 */
router.post('/admin/login', adminLoginLimiter, (req, res) => {
    const { password } = req.body || {};
    if (!isAdminPasswordValid(password)) return res.status(401).json({ error: "Unauthorized" });
    setAdminSessionCookie(req, res);
    res.json({ success: true });
});

/**
 * @swagger
 * /api/admin/logout:
 *   post:
 *     summary: Clear the admin session cookie
 *     tags: [Admin]
 *     responses:
 *       200:
 *         description: Session cookie cleared
 */
router.post('/admin/logout', (req, res) => {
    clearAdminSessionCookie(req, res);
    res.json({ success: true });
});

/**
 * @swagger
 * /api/admin/session:
 *   get:
 *     summary: Check whether the caller holds a valid admin session
 *     tags: [Admin]
 *     responses:
 *       200:
 *         description: Always 200; the body carries the boolean
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 authenticated: { type: boolean }
 */
router.get('/admin/session', (req, res) => {
    res.json({ authenticated: isAdminRequest(req) });
});

// Everything under /admin beyond this point requires the session
// cookie (or the OIDC ADMIN_EMAILS path — see adminAuth.js).
router.use('/admin', requireAdminSession);

router.get('/admin/analytics', async (req, res) => {
    try {
        res.json(await analyticsService.getAnalytics());
    } catch (error) {
        console.error('Error loading analytics:', error);
        res.status(500).json({ error: 'Failed to load analytics' });
    }
});


/**
 * @swagger
 * /api/admin/pending:
 *   post:
 *     summary: List segments pending moderation
 *     tags: [Admin]
 *     security:
 *       - AdminSession: []
 *     responses:
 *       200:
 *         description: Pending moderation queue, enriched with titles
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *       401:
 *         description: No valid admin session
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/admin/keys/:id/harvest-reset', async (req, res) => {
    try {
        await harvestGuard.reset(req.params.id);
        res.json({ ok: true });
    } catch {
        res.status(500).json({ error: 'Harvest reset failed' });
    }
});

router.post('/admin/pending', async (req, res) => {
  try {
    const data = await skipService.getPendingModeration();

    const enrich = async (list) => {
        return Promise.all(list.map(async (item) => {
            const parts = String(item.fullId || '').split(':');
            const imdbId = parts[0];
            const season = parts[1];
            const episode = parts[2];

            let title = imdbId;


            const cached = cacheService.getMetadata(imdbId);
            if (cached) {
                title = cached.Title;
            } else {

                try {
                    const metaRes = await axios.get(`https://v3-cinemeta.strem.io/meta/series/${imdbId}.json`, { timeout: 5000 });
                    if (metaRes.data?.meta?.name) {
                        title = metaRes.data.meta.name;

                        cacheService.setMetadata(imdbId, { Title: title });
                    }
                } catch {

                    try {
                        const movieRes = await axios.get(`https://v3-cinemeta.strem.io/meta/movie/${imdbId}.json`, { timeout: 5000 });
                        if (movieRes.data?.meta?.name) {
                            title = movieRes.data.meta.name;
                            cacheService.setMetadata(imdbId, { Title: title });
                        }
                    } catch { }
                }
            }

            const displayTitle = season && episode ? `${title} S${season}E${episode}` : title;
            return { ...item, displayTitle, imdbId };
        }));
    };


    const pending = await enrich(data.pending);
    const reported = await enrich(data.reported);

    res.json({ pending, reported });
  } catch (error) {
    console.error('Error loading moderation queue:', error);
    res.status(500).json({ error: 'Failed to load moderation queue' });
  }
});


/**
 * @swagger
 * /api/admin/resolve:
 *   post:
 *     summary: Resolve one pending moderation item
 *     tags: [Admin]
 *     security:
 *       - AdminSession: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [fullId, index, action]
 *             properties:
 *               fullId: { type: string, example: 'tt0903747:1:1' }
 *               index: { type: integer }
 *               action: { type: string, example: approve }
 *     responses:
 *       200:
 *         description: Resolution result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *       401:
 *         description: No valid admin session
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/admin/resolve', async (req, res) => {
    try {
        const { fullId, index, action } = req.body || {};
        if (!isValidVideoId(fullId)) return res.status(400).json({ error: "Invalid fullId" });
        if (!isIntInRange(index, 0, 100000)) return res.status(400).json({ error: "Invalid index" });
        if (!MODERATION_ACTIONS.includes(action)) return res.status(400).json({ error: "Invalid action" });
        const success = await skipService.resolveModeration(fullId, index, action);
        res.json({ success });
    } catch (error) {
        console.error('Error resolving moderation item:', error);
        res.status(500).json({ error: 'Failed to resolve moderation item' });
    }
});


/**
 * @swagger
 * /api/admin/resolve-bulk:
 *   post:
 *     summary: Resolve multiple pending moderation items
 *     tags: [Admin]
 *     security:
 *       - AdminSession: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [items, action]
 *             properties:
 *               items:
 *                 type: array
 *                 items:
 *                   type: object
 *                   additionalProperties: true
 *               action: { type: string, example: approve }
 *     responses:
 *       200:
 *         description: Bulk resolution result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *       401:
 *         description: No valid admin session
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/admin/resolve-bulk', async (req, res) => {
    try {
        const { items, action } = req.body || {};
        if (!items || !Array.isArray(items) || items.length > 200) return res.status(400).json({ error: "Invalid items" });
        if (!MODERATION_ACTIONS.includes(action)) return res.status(400).json({ error: "Invalid action" });
        for (const item of items) {
            if (!item || !isValidVideoId(item.fullId) || !isIntInRange(item.index, 0, 100000)) {
                return res.status(400).json({ error: "Invalid item" });
            }
        }

        const count = await skipService.resolveModerationBulk(items, action);
        res.json({ success: true, count });
    } catch (error) {
        console.error('Error resolving moderation items:', error);
        res.status(500).json({ error: 'Failed to resolve moderation items' });
    }
});


const indexerService = require('../services/indexer');


/**
 * @swagger
 * /api/admin/indexer/status:
 *   post:
 *     summary: Get external-source indexer status
 *     tags: [Admin]
 *     security:
 *       - AdminSession: []
 *     responses:
 *       200:
 *         description: Operation result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *       401:
 *         description: No valid admin session
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/admin/indexer/status', async (req, res) => {
    try {
        const state = await indexerService.getIntroLookupState();
        res.json(state);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});


/**
 * @swagger
 * /api/admin/indexer/trigger:
 *   post:
 *     summary: Trigger an indexer run
 *     tags: [Admin]
 *     security:
 *       - AdminSession: []
 *     responses:
 *       200:
 *         description: Operation result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *       401:
 *         description: No valid admin session
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/admin/indexer/trigger', async (req, res) => {
    try {
        const result = await indexerService.triggerIntroLookupIndex();
        res.json(result);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});


/**
 * @swagger
 * /api/admin/indexer/reset:
 *   post:
 *     summary: Reset indexer state
 *     tags: [Admin]
 *     security:
 *       - AdminSession: []
 *     responses:
 *       200:
 *         description: Operation result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *       401:
 *         description: No valid admin session
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/admin/indexer/reset', async (req, res) => {
    try {
        const result = await indexerService.resetIntroLookupState();
        res.json(result);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});


/**
 * @swagger
 * /api/admin/indexer/external-source/status:
 *   post:
 *     summary: Get MediaLookup indexer status
 *     tags: [Admin]
 *     security:
 *       - AdminSession: []
 *     responses:
 *       200:
 *         description: Operation result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *       401:
 *         description: No valid admin session
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/admin/indexer/external-source/status', async (req, res) => {
    try {
        const state = await indexerService.getMediaLookupState();
        res.json(state);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});


/**
 * @swagger
 * /api/admin/indexer/external-source/trigger:
 *   post:
 *     summary: Trigger a MediaLookup indexer run
 *     tags: [Admin]
 *     security:
 *       - AdminSession: []
 *     responses:
 *       200:
 *         description: Operation result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *       401:
 *         description: No valid admin session
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/admin/indexer/external-source/trigger', async (req, res) => {
    try {
        const result = await indexerService.triggerMediaLookupIndex();
        res.json(result);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});


/**
 * @swagger
 * /api/admin/indexer/external-source/reset:
 *   post:
 *     summary: Reset MediaLookup indexer state
 *     tags: [Admin]
 *     security:
 *       - AdminSession: []
 *     responses:
 *       200:
 *         description: Operation result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *       401:
 *         description: No valid admin session
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/admin/indexer/external-source/reset', async (req, res) => {
    try {
        const result = await indexerService.resetMediaLookupState();
        res.json(result);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});


/**
 * @swagger
 * /api/admin/indexer/external-source-c/status:
 *   post:
 *     summary: Get DumpImport indexer status
 *     tags: [Admin]
 *     security:
 *       - AdminSession: []
 *     responses:
 *       200:
 *         description: Operation result
 *       401:
 *         description: No valid admin session
 */
router.post('/admin/indexer/external-source-c/status', async (req, res) => {
    try {
        const state = await indexerService.getDumpImportState();
        res.json(state);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});


/**
 * @swagger
 * /api/admin/indexer/external-source-c/trigger:
 *   post:
 *     summary: Trigger a DumpImport indexer run
 *     tags: [Admin]
 *     security:
 *       - AdminSession: []
 *     responses:
 *       200:
 *         description: Operation result
 *       401:
 *         description: No valid admin session
 */
router.post('/admin/indexer/external-source-c/trigger', async (req, res) => {
    try {
        const result = await indexerService.triggerDumpImport();
        res.json(result);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});


/**
 * @swagger
 * /api/admin/indexer/external-source-c/reset:
 *   post:
 *     summary: Reset DumpImport indexer state
 *     tags: [Admin]
 *     security:
 *       - AdminSession: []
 *     responses:
 *       200:
 *         description: Operation result
 *       401:
 *         description: No valid admin session
 */
router.post('/admin/indexer/external-source-c/reset', async (req, res) => {
    try {
        const result = await indexerService.resetDumpImportState();
        res.json(result);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});


const bannerRepository = require('../repositories/banner.repository');

/**
 * @swagger
 * /api/banner:
 *   get:
 *     summary: Current site banner configuration
 *     tags: [Public]
 *     responses:
 *       200:
 *         description: Banner config (message, level, enabled)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Banner'
 */
router.get('/banner', async (req, res) => {
    try {
        const config = await bannerRepository.getBannerConfig();
        res.json(config);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

/**
 * @swagger
 * /api/admin/banner/update:
 *   post:
 *     summary: Update the site banner
 *     tags: [Admin]
 *     security:
 *       - AdminSession: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               message: { type: string }
 *               level: { type: string, example: info }
 *               enabled: { type: boolean }
 *     responses:
 *       200:
 *         description: Operation result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *       401:
 *         description: No valid admin session
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/admin/banner/update', async (req, res) => {
    const { message, level, enabled } = req.body || {};
    if (message !== undefined && (typeof message !== 'string' || message.length > 300)) {
        return res.status(400).json({ error: "Invalid message" });
    }
    if (level !== undefined && !BANNER_LEVELS.includes(level)) {
        return res.status(400).json({ error: "Invalid level" });
    }
    if (enabled !== undefined && typeof enabled !== 'boolean') {
        return res.status(400).json({ error: "Invalid enabled flag" });
    }
    try {
        const config = await bannerRepository.updateBannerConfig(message, level, enabled);
        res.json({ success: true, config });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ---- Auto-moderation (Loop 6) ------------------------------------
// Recent auto actions, one-call revert, and the config kill switch.
// All under the /admin session guard above.
const automod = require('../services/automod');

router.post('/admin/automod/recent', async (req, res) => {
    try {
        const limit = isIntInRange(req.body?.limit, 1, 200) ? req.body.limit : 50;
        const entries = await automod.recent(limit);
        res.json({ success: true, entries });
    } catch (e) {
        res.status(500).json({ error: 'Failed to load automod activity' });
    }
});

router.post('/admin/automod/revert', async (req, res) => {
    try {
        const { auditId } = req.body || {};
        if (!auditId || typeof auditId !== 'string') {
            return res.status(400).json({ error: 'auditId required' });
        }
        const result = await automod.revert(auditId, 'admin');
        if (!result.ok) return res.status(400).json({ error: result.error });
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: 'Failed to revert automod action' });
    }
});

router.post('/admin/automod/toggle', async (req, res) => {
    try {
        const { disabled } = req.body || {};
        if (typeof disabled !== 'boolean') {
            return res.status(400).json({ error: 'disabled (boolean) required' });
        }
        const state = await automod.setDisabled(disabled);
        res.json({ success: true, ...state });
    } catch (e) {
        res.status(500).json({ error: 'Failed to toggle automod' });
    }
});

// ---- Moderation V2 exceptions queue ------------------------------
// Held segments and consensus conflicts: the only surface the owner
// still works by hand. Held rows resolve through the existing
// /api/admin/resolve flow (approve releases the hold, delete
// tombstones); conflicts resolve by picking the winning cluster.
const moderationV2Svc = require('../services/moderation-v2');
const { SEGMENTS: SEGMENT_CONSTS } = require('../config/constants');

router.post('/admin/exceptions', async (req, res) => {
    try {
        const data = await moderationV2Svc.getExceptions();
        res.json({ success: true, ...data });
    } catch (e) {
        console.error('Error loading exceptions queue:', e);
        res.status(500).json({ error: 'Failed to load exceptions queue' });
    }
});

router.post('/admin/exceptions/resolve-conflict', async (req, res) => {
    try {
        const { fullId, label, keep } = req.body || {};
        if (!isValidVideoId(fullId)) return res.status(400).json({ error: 'Invalid fullId' });
        if (!SEGMENT_CONSTS.LABELS.includes(label)) return res.status(400).json({ error: 'Invalid label' });
        if (!keep || !Number.isFinite(keep.medianStart) || !Number.isFinite(keep.medianEnd)) {
            return res.status(400).json({ error: 'Invalid keep cluster' });
        }
        const result = await moderationV2Svc.resolveConflict({ fullId, label, keep });
        if (!result.ok) return res.status(400).json({ error: result.error });
        res.json({ success: true, ...result });
    } catch (e) {
        console.error('Error resolving conflict:', e);
        res.status(500).json({ error: 'Failed to resolve conflict' });
    }
});

module.exports = router;

