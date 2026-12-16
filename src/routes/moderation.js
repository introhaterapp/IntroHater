const express = require('express');
const router = express.Router();
const axios = require('axios');

const skipService = require('../services/skip-service');
const cacheService = require('../services/cache-service');

const ADMIN_PASS = process.env.ADMIN_PASSWORD;

const { timingSafeEqual } = require('crypto');

// Fail closed: when ADMIN_PASSWORD is not configured, every admin check
// must reject. The previous inline checks (`password !== ADMIN_PASS`)
// passed when both were undefined — i.e. omitting `password` from the
// request body authenticated successfully on any deployment where the
// env var was missing. Comparison is constant-time to avoid leaking the
// password through response timing.
function isAdminPasswordValid(password) {
    if (!ADMIN_PASS || typeof password !== 'string' || password.length === 0) return false;
    const candidate = Buffer.from(password);
    const expected = Buffer.from(ADMIN_PASS);
    return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}


/**
 * @swagger
 * /api/admin/pending:
 *   post:
 *     summary: List segments pending moderation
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
 *                 description: The server ADMIN_PASSWORD.
 *     responses:
 *       200:
 *         description: Pending moderation queue, enriched with titles
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *       401:
 *         description: Wrong admin password
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/admin/pending', async (req, res) => {
    const { password } = req.body;
    if (!isAdminPasswordValid(password)) return res.status(401).json({ error: "Unauthorized" });

    const data = await skipService.getPendingModeration();

    const enrich = async (list) => {
        return Promise.all(list.map(async (item) => {
            const parts = item.fullId.split(':');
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
});


/**
 * @swagger
 * /api/admin/resolve:
 *   post:
 *     summary: Resolve one pending moderation item
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [password, fullId, index, action]
 *             properties:
 *               password: { type: string }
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
 *         description: Wrong admin password
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/admin/resolve', async (req, res) => {
    const { password, fullId, index, action } = req.body;
    if (!isAdminPasswordValid(password)) return res.status(401).json({ error: "Unauthorized" });

    const success = await skipService.resolveModeration(fullId, index, action);
    res.json({ success });
});


/**
 * @swagger
 * /api/admin/resolve-bulk:
 *   post:
 *     summary: Resolve multiple pending moderation items
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [password, items, action]
 *             properties:
 *               password: { type: string }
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
 *         description: Wrong admin password
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/admin/resolve-bulk', async (req, res) => {
    const { password, items, action } = req.body;
    if (!isAdminPasswordValid(password)) return res.status(401).json({ error: "Unauthorized" });
    if (!items || !Array.isArray(items)) return res.status(400).json({ error: "Invalid items" });

    const count = await skipService.resolveModerationBulk(items, action);
    res.json({ success: true, count });
});


const indexerService = require('../services/indexer');


/**
 * @swagger
 * /api/admin/indexer/status:
 *   post:
 *     summary: Get external-source indexer status
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [password]
 *             properties:
 *               password: { type: string }
 *     responses:
 *       200:
 *         description: Operation result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *       401:
 *         description: Wrong admin password
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/admin/indexer/status', async (req, res) => {
    const { password } = req.body;
    if (!isAdminPasswordValid(password)) return res.status(401).json({ error: "Unauthorized" });

    try {
        const state = await indexerService.getIntroDBState();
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
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [password]
 *             properties:
 *               password: { type: string }
 *     responses:
 *       200:
 *         description: Operation result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *       401:
 *         description: Wrong admin password
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/admin/indexer/trigger', async (req, res) => {
    const { password } = req.body;
    if (!isAdminPasswordValid(password)) return res.status(401).json({ error: "Unauthorized" });

    try {
        const result = await indexerService.triggerIntroDBIndex();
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
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [password]
 *             properties:
 *               password: { type: string }
 *     responses:
 *       200:
 *         description: Operation result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *       401:
 *         description: Wrong admin password
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/admin/indexer/reset', async (req, res) => {
    const { password } = req.body;
    if (!isAdminPasswordValid(password)) return res.status(401).json({ error: "Unauthorized" });

    try {
        const result = await indexerService.resetIntroDBState();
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
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [password]
 *             properties:
 *               password: { type: string }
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
 *         description: Wrong admin password
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/admin/banner/update', async (req, res) => {
    const { password, message, level, enabled } = req.body;
    if (!isAdminPasswordValid(password)) return res.status(401).json({ error: "Unauthorized" });

    try {
        const config = await bannerRepository.updateBannerConfig(message, level, enabled);
        res.json({ success: true, config });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

module.exports = router;

