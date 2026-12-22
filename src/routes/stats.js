

const express = require('express');
const router = express.Router();

const skipService = require('../services/skip-service');
const catalogService = require('../services/catalog');
const userService = require('../services/user-service');
const cacheService = require('../services/cache-service');
const { requireDebridAuth: requireRdAuth, sessionOrDebridAuth } = require('../middleware/debridAuth');
const { STATS, ANIME_TS } = require('../config/constants');



let globalStats = {
    users: 0,
    skips: STATS.EXTERNAL_ESTIMATE,
    savedTime: 0,
    votes: 0,
    segments: 0,
    showCount: 0,
    episodeCount: 0
};

const { performance } = require('perf_hooks');
const axios = require('axios');

async function refreshGlobalStats() {
    const start = performance.now();
    try {
        console.log(`[Stats] [${new Date().toISOString()}] Refreshing global stats...`);

        const [userStats, localSegmentCount, animeTimesRes, catalogStats] = await Promise.all([
            userService.getStats().catch(e => { console.warn("[Stats] User stats failed:", e.message); return {}; }),
            skipService.getSegmentCount().catch(e => { console.warn("[Stats] Segment count failed:", e.message); return 0; }),
            // B-3: client ID comes from env only; skip the call when unset.
            (ANIME_TS.CLIENT_ID
                ? axios.post(ANIME_TS.BASE_URL,
                    { query: `query { counts { timestamps shows episodes } }` },
                    {
                        headers: { 'X-Client-ID': ANIME_TS.CLIENT_ID },
                        timeout: 5000
                    }
                )
                : Promise.resolve({ data: { data: { counts: { timestamps: 0, shows: 0, episodes: 0 } } } })
            ).catch(e => { console.warn("[Stats] ExternalSourceE failed:", e.message); return { data: { data: { counts: { timestamps: 0, shows: 0, episodes: 0 } } } }; }),
            catalogService.getCatalogStats().catch(e => { console.warn("[Stats] Catalog stats failed:", e.message); return { showCount: 0, episodeCount: 0 }; })
        ]);

        const { userCount = 0, voteCount = 0, totalSavedTime = 0 } = userStats;
        const animeTimesCount = animeTimesRes.data?.data?.counts?.timestamps || 0;
        const animeTimesShows = animeTimesRes.data?.data?.counts?.shows || 0;
        const animeTimesEpisodes = animeTimesRes.data?.data?.counts?.episodes || 0;

        globalStats = {
            users: userCount,
            skips: (localSegmentCount || 0) + STATS.EXTERNAL_ESTIMATE + animeTimesCount,
            savedTime: totalSavedTime,
            votes: voteCount,
            segments: localSegmentCount || 0,
            showCount: (catalogStats.showCount || 0) + animeTimesShows,
            episodeCount: (catalogStats.episodeCount || 0) + animeTimesEpisodes,
            lastUpdated: new Date().toISOString()
        };
        console.log(`[Stats] Global stats updated successfully. Total time: ${Math.round(performance.now() - start)}ms`);
    } catch (e) {
        console.error(`[Stats] Critical Refresh Failure:`, e);
    }
}


refreshGlobalStats();
setInterval(refreshGlobalStats, STATS.REFRESH_INTERVAL_MS).unref();




/**
 * @swagger
 * /api/leaderboard:
 *   get:
 *     summary: Top 100 contributors
 *     tags: [Public]
 *     responses:
 *       200:
 *         description: Ranked contributor list (user IDs truncated for privacy)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 users:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/LeaderboardUser'
 *                 lastUpdated:
 *                   type: string
 *                   format: date-time
 */
// The leaderboard aggregation takes ~4s on the production box (it
// scans the users collection and the contributor breakdown) and the
// board changes slowly — cache the payload for 60s (Loop 4).
let leaderboardCache = null;
const LEADERBOARD_CACHE_TTL_MS = 60 * 1000;

router.get('/leaderboard', async (req, res) => {
    if (leaderboardCache && Date.now() - leaderboardCache.at < LEADERBOARD_CACHE_TTL_MS) {
        return res.json(leaderboardCache.payload);
    }
    const board = await userService.getLeaderboard(100);
    const payload = {
        users: board.map((u, i) => ({
            rank: i + 1,
            userId: u.userId ? u.userId.substring(0, 8) + '...' : 'anonymous',
            segments: u.segments,
            votes: u.votes,
            savedTime: u.savedTime || 0
        })),
        lastUpdated: new Date().toISOString()
    };
    leaderboardCache = { at: Date.now(), payload };
    res.json(payload);
});


/**
 * @swagger
 * /api/activity:
 *   get:
 *     summary: Recent segment contributions
 *     description: The 20 most recent contributions, enriched with show titles. Useful as a lightweight change feed for integrators.
 *     tags: [Public]
 *     responses:
 *       200:
 *         description: Recent activity items, newest first
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/ActivityItem'
 */
router.get('/activity', async (req, res) => {
    try {
        const recent = await skipService.getRecentSegments(50);

        const enriched = await Promise.all(recent.map(async (r) => {
            const parts = r.videoId.split(':');
            const imdbId = parts[0];
            const season = parts[1];
            const episode = parts[2];
            let title = imdbId;

            const cached = cacheService.getMetadata(imdbId);
            if (cached) {
                title = cached.Title;
            } else {
                try {
                    const show = await catalogService.getShowByImdbId(imdbId);
                    if (show && show.title) {
                        title = show.title;
                        cacheService.setMetadata(imdbId, { Title: show.title });
                    }
                } catch { }
            }

            let episodeInfo = null;
            if (season && episode) {
                episodeInfo = `S${season}E${episode}`;
            }

            return {
                videoId: r.videoId,
                title: title,
                episode: episodeInfo,
                label: r.label || 'Intro',
                timestamp: r.createdAt || new Date()
            };
        }));

        const seen = new Set();
        const deduplicated = enriched.filter(item => {
            if (seen.has(item.videoId)) return false;
            seen.add(item.videoId);
            return true;
        }).slice(0, 20);

        res.json(deduplicated);
    } catch (e) {
        console.error('[API] Activity error:', e.message);
        res.status(500).json([]);
    }
});


/**
 * @swagger
 * /api/stats:
 *   get:
 *     summary: Global statistics (integrator endpoint)
 *     description: Totals for the whole service — registered users, skips served, seconds of viewing time saved, segment counts, catalog size, and per-source segment counts.
 *     tags: [Public]
 *     responses:
 *       200:
 *         description: Global stats object
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/Stats'
 *                 - type: object
 *                   properties:
 *                     segments: { type: 'integer', example: 160800 }
 *                     votes: { type: 'integer', example: 7893 }
 *                     lastUpdated: { type: 'string', format: date-time }
 *             example:
 *               users: 2254
 *               skips: 351408
 *               savedTime: 937657
 *               votes: 7893
 *               segments: 160800
 *               showCount: 4249
 *               episodeCount: 51227
 *               lastUpdated: '2026-01-01T00:00:00.000Z'
 */
router.get('/stats', (req, res) => {
    res.json(globalStats);
});


/**
 * @swagger
 * /api/stats/personal:
 *   post:
 *     summary: Personal stats for a contributor
 *     description: The caller's identity is derived from their debrid key — the key itself is the account. Returns contribution counts, leaderboard rank, and recent watch history.
 *     tags: [User]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/DebridKeyField'
 *     responses:
 *       200:
 *         description: Personal stats, including rank and watch history
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *       400:
 *         description: Missing debrid key
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       401:
 *         description: Invalid debrid key
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/stats/personal', sessionOrDebridAuth, async (req, res) => {
    try {
        const userId = req.userId;
        const stats = await userService.getUserStats(userId);

        if (stats) {
            const leaderboard = await userService.getLeaderboard(1000);
            const rank = leaderboard.findIndex(u => u.userId === userId) + 1;
            const breakdownData = await skipService.getContributorBreakdown(userId);
            const breakdown = {
                byLabel: breakdownData.byLabel || {},
                total: breakdownData.total || 0,
                verified: breakdownData.verified || 0
            };

            const enrichedHistory = await Promise.all((stats.watchHistory || []).slice(0, 15).map(async (item) => {
                const parts = item.videoId.split(':');
                const imdbId = parts[0];
                const season = parts[1];
                const episode = parts[2];

                let title = imdbId;
                let poster = null;

                const cached = cacheService.getMetadata(imdbId);
                if (cached) {
                    title = cached.Title;
                    poster = cached.Poster !== "N/A" ? cached.Poster : null;
                } else {
                    try {
                        const data = await catalogService.fetchMetadata(imdbId);
                        if (data) {
                            title = data.Title;
                            poster = data.Poster;
                            cacheService.setMetadata(imdbId, data);
                        }
                    } catch { }
                }

                return {
                    ...item,
                    title: season && episode ? `${title} S${season}E${episode}` : title,
                    poster: poster
                };
            }));

            res.json({
                ...stats,
                userId: userId,
                savedTime: stats.savedTime || 0,
                rank: rank > 0 ? rank : "-",
                history: enrichedHistory,
                breakdown,
                showsContributed: breakdownData.showsContributed || 0,
                approvalRate: breakdown.total > 0 ? Math.round(breakdown.verified / breakdown.total * 100) : null,
                firstSeen: stats.firstSeen || null
            });
        } else {
            res.json({
                userId: userId,
                segments: 0,
                votes: 0,
                savedTime: 0,
                rank: "-",
                history: [],
                breakdown: { byLabel: {}, total: 0, verified: 0 },
                showsContributed: 0,
                approvalRate: null,
                firstSeen: null
            });
        }
    } catch (e) {
        console.error("Personal Stats error:", e);
        res.status(500).json({ error: "Internal server error" });
    }
});

module.exports = router;
