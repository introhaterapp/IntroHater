

const express = require('express');
const router = express.Router();

const skipService = require('../services/skip-service');
const cacheRepository = require('../repositories/cache.repository');
const skipRepository = require('../repositories/skip.repository');
const catalogService = require('../services/catalog');
const userService = require('../services/user-service');
const cacheService = require('../services/cache-service');
const { requireDebridAuth: requireRdAuth, sessionOrDebridAuth } = require('../middleware/debridAuth');
const { STATS, ANIME_TS } = require('../config/constants');
const UPSTREAM = require('../config/upstream');



let globalStats = {
    users: 0,
    skips: STATS.EXTERNAL_ESTIMATE,
    savedTime: 0,
    votes: 0,
    segments: 0,
    submissions: 0,
    showCount: 0,
    episodeCount: 0,
    episodesTracked: 0,
    mediaTracked: 0
};

let generousStats = { episodesTracked: 0, mediaTracked: 0 };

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
            // Generous counters (Dec 25, 2026): submissions counts every
            // segment record stored in the database, including held and
            // unverified candidates, not only the records the consensus
            // layer serves. episodesTracked and mediaTracked come from
            // refreshGenerousStats below.
            submissions: localSegmentCount || 0,
            showCount: (catalogStats.showCount || 0) + animeTimesShows,
            episodeCount: (catalogStats.episodeCount || 0) + animeTimesEpisodes,
            episodesTracked: generousStats.episodesTracked,
            mediaTracked: generousStats.mediaTracked,
            lastUpdated: new Date().toISOString()
        };
        console.log(`[Stats] Global stats updated successfully. Total time: ${Math.round(performance.now() - start)}ms`);
    } catch (e) {
        console.error(`[Stats] Critical Refresh Failure:`, e);
    }
}


refreshGlobalStats();
setInterval(refreshGlobalStats, STATS.REFRESH_INTERVAL_MS).unref();

// Generous tracking counters, refreshed on a slow cadence because the
// distinct-episode scan walks the provider caches (about a minute of
// background work). Definitions, kept honest:
// - episodesTracked: distinct episodes we hold any lookup data for:
//   episodes in the segment database plus every episode key in the
//   Provider caches, plus per-episode anime cache entries.
// - mediaTracked: distinct shows we hold segments for or have walked
//   with the mirror indexer, plus movies with segments.
// (generousStats itself is declared next to globalStats above.)
async function refreshGenerousStats() {
    const start = performance.now();
    try {
        await cacheRepository.ensureInit();
        await skipRepository.ensureInit();
        const caches = cacheRepository.collection;
        const skips = skipRepository.collection;

        let epAgg;
        let providerEntries = 0;
        if (UPSTREAM.TRACKING) {
            epAgg = await caches.aggregate([
                { $match: { key: UPSTREAM.TRACKING.SEGMENT_CACHE_KEY } },
                { $project: { _id: { $substrCP: ['$key', { $add: [{ $indexOfCP: ['$key', ':'] }, 1] }, 64] } } },
                {
                    $unionWith: {
                        coll: 'skips',
                        pipeline: [
                            { $match: { fullId: /^tt\d+:\d+:\d+$/ } },
                            { $project: { _id: '$fullId' } }
                        ]
                    }
                },
                { $group: { _id: '$_id' } },
                { $count: 'n' }
            ], { allowDiskUse: true }).toArray();
            providerEntries = await caches.countDocuments({ key: UPSTREAM.TRACKING.ANIME_CACHE_KEY });
        } else {
            epAgg = await skips.aggregate([
                { $match: { fullId: /^tt\d+:\d+:\d+$/ } },
                { $group: { _id: '$fullId' } },
                { $count: 'n' }
            ]).toArray();
        }
        const episodesTracked = (epAgg[0]?.n || 0) + providerEntries;

        const series = new Set(await skips.distinct('seriesId'));
        const stateDocs = UPSTREAM.TRACKING ? await caches.find({ key: UPSTREAM.TRACKING.INDEXER_STATE_KEY }).toArray() : [];
        for (const d of stateDocs) {
            try {
                const v = typeof d.value === 'string' ? JSON.parse(d.value) : d.value;
                (v?.doneShows || []).forEach(s => series.add(s));
            } catch { }
        }
        const movieDocs = await skips.countDocuments({ fullId: /^tt\d+$/ });

        generousStats = { episodesTracked, mediaTracked: series.size + movieDocs };
        // Patch the live payload immediately; the 15-minute global
        // refresh would otherwise keep serving zeros until its next run.
        globalStats.episodesTracked = generousStats.episodesTracked;
        globalStats.mediaTracked = generousStats.mediaTracked;
        console.log(`[Stats] Generous stats updated in ${Math.round(performance.now() - start)}ms:`, generousStats);
    } catch (e) {
        console.warn('[Stats] Generous stats refresh failed:', e.message);
    }
}

setTimeout(refreshGenerousStats, 90 * 1000).unref();
setInterval(refreshGenerousStats, 6 * 60 * 60 * 1000).unref();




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
// The board is computed from the segment store's contributor
// attribution (arm108: every submit door, not only web sessions)
// and takes a few seconds over ~580k segments, while the board
// changes slowly. Cache the computed rows for 5 minutes; past that,
// serve the stale rows and refresh in the background (the same
// stale-while-revalidate pattern as the v1 episodes cache).
//
// Time Saved is gone from this payload. The stored savedTime
// measures a person's own viewing under a watcher identity, and
// skip events carry no segment authorship, so there is no honest
// per-contributor saved-time number to show: every real
// contributor's stored value was 0 and every top saver had 0
// segments. The global figure still lives in /api/stats.
let leaderboardCache = null;
let leaderboardRefreshing = false;
const LEADERBOARD_CACHE_TTL_MS = 5 * 60 * 1000;

function leaderboardPayload(rows, sortBy) {
    const other = sortBy === 'segments' ? 'votes' : 'segments';
    const sorted = [...rows].sort((a, b) =>
        (b[sortBy] - a[sortBy]) || (b[other] - a[other]) || String(a.userId).localeCompare(String(b.userId)));
    return {
        users: sorted.slice(0, 100).map((u, i) => ({
            rank: i + 1,
            userId: userService.formatContributorId(u.userId),
            // A stored display name wins. Without one, partner
            // identities render their full partner name (arm111:
            // partnerLabelFor; previously they fell back to the
            // truncated userId, which read as a raw identifier),
            // and every other account renders a friendly pseudonym
            // derived deterministically from its full ID (arm109).
            // The "You" highlight keys off userId, never this label.
            name: u.name || (String(u.userId || '').startsWith('partner:')
                ? userService.partnerLabelFor(u.userId)
                : userService.pseudonymFor(u.userId)),
            segments: u.segments,
            votes: u.votes
        })),
        lastUpdated: new Date().toISOString()
    };
}

router.get('/leaderboard', async (req, res) => {
    const sortBy = ['segments', 'votes'].includes(req.query.sort) ? req.query.sort : 'segments';
    if (leaderboardCache && Date.now() - leaderboardCache.at < LEADERBOARD_CACHE_TTL_MS) {
        return res.json(leaderboardPayload(leaderboardCache.rows, sortBy));
    }
    if (leaderboardCache) {
        res.json(leaderboardPayload(leaderboardCache.rows, sortBy));
        if (!leaderboardRefreshing) {
            leaderboardRefreshing = true;
            userService.getContributorBoard()
                .then(rows => { leaderboardCache = { at: Date.now(), rows }; })
                .catch(e => console.error('[API] Leaderboard refresh failed:', e.message))
                .finally(() => { leaderboardRefreshing = false; });
        }
        return;
    }
    try {
        const rows = await userService.getContributorBoard();
        leaderboardCache = { at: Date.now(), rows };
        return res.json(leaderboardPayload(rows, sortBy));
    } catch (e) {
        // Never hang the request on a repository failure (an async
        // rejection here leaves the response unsent): serve an empty
        // board and let the next request retry.
        console.error('[API] Leaderboard error:', e.message);
        return res.json({ users: [], lastUpdated: new Date().toISOString() });
    }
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
 *                     submissions: { type: 'integer', example: 471460, description: 'Every segment record stored in the database, including held and unverified candidates, not only consensus winners.' }
 *                     episodesTracked: { type: 'integer', example: 819013, description: 'Distinct episodes with any lookup data held, across the segment database and the provider caches.' }
 *                     mediaTracked: { type: 'integer', example: 12612, description: 'Distinct shows tracked (segments held or mirror-walked) plus movies with segments.' }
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
            // Rank is a positive integer or null, never a
            // display string (arm131): consumers read it
            // numerically, and the old "-" placeholder for
            // unranked accounts coerced to NaN in the homepage
            // signed-in strip ("Your rank #NaN").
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
                rank: rank > 0 ? rank : null,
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
                rank: null,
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
