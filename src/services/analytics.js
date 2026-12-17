// Aggregations behind GET /api/admin/analytics (admin session only).
// Everything here reads data the app already records: the apiUsage
// event log (one row per API-key request), the addon token store
// (lastUsed per connected user), the user stats, and the dailyStats
// counters. Nothing is written by this service.

const mongoService = require('./mongodb');
const userService = require('./user-service');
const dailyStats = require('./daily-stats');

const DAY_MS = 24 * 60 * 60 * 1000;

async function getApiUsageSummary() {
    const col = await mongoService.getCollection('apiUsage');
    if (!col) return null;
    const now = Date.now();
    const since30 = new Date(now - 30 * DAY_MS);

    const [total, last24h, last7d, last30d, perDay, topEndpoints, topKeys] = await Promise.all([
        col.countDocuments({}),
        col.countDocuments({ timestamp: { $gte: new Date(now - DAY_MS) } }),
        col.countDocuments({ timestamp: { $gte: new Date(now - 7 * DAY_MS) } }),
        col.countDocuments({ timestamp: { $gte: since30 } }),
        col.aggregate([
            { $match: { timestamp: { $gte: since30 } } },
            {
                $group: {
                    _id: { $dateToString: { format: '%Y-%m-%d', date: '$timestamp' } },
                    calls: { $sum: 1 }
                }
            },
            { $sort: { _id: -1 } }
        ]).toArray(),
        col.aggregate([
            { $group: { _id: '$endpoint', calls: { $sum: 1 } } },
            { $sort: { calls: -1 } },
            { $limit: 10 }
        ]).toArray(),
        col.aggregate([
            { $group: { _id: '$apiKeyId', calls: { $sum: 1 }, lastCall: { $max: '$timestamp' } } },
            { $sort: { calls: -1 } },
            { $limit: 10 },
            { $lookup: { from: 'apiKeys', localField: '_id', foreignField: '_id', as: 'key' } },
            { $unwind: { path: '$key', preserveNullAndEmptyArrays: true } },
            {
                $project: {
                    _id: 0,
                    calls: 1,
                    lastCall: 1,
                    name: { $ifNull: ['$key.name', 'Unnamed key'] }
                }
            }
        ]).toArray()
    ]);

    return {
        total,
        last24h,
        last7d,
        last30d,
        perDay: perDay.map(d => ({ date: d._id, calls: d.calls })),
        topEndpoints: topEndpoints.map(d => ({ endpoint: d._id, calls: d.calls })),
        topKeys
    };
}

async function getConnectedUsers() {
    const col = await mongoService.getCollection('tokens');
    if (!col) return null;
    // lastUsed is stored as an ISO string; ISO strings sort and
    // compare chronologically, so string thresholds are correct.
    const iso = ms => new Date(ms).toISOString();
    const now = Date.now();
    const [total, active24h, active7d, active30d] = await Promise.all([
        col.countDocuments({}),
        col.countDocuments({ lastUsed: { $gte: iso(now - DAY_MS) } }),
        col.countDocuments({ lastUsed: { $gte: iso(now - 7 * DAY_MS) } }),
        col.countDocuments({ lastUsed: { $gte: iso(now - 30 * DAY_MS) } })
    ]);
    return { total, active24h, active7d, active30d };
}

async function getAnalytics() {
    const [totals, daily, apiUsage, connectedUsers, board] = await Promise.all([
        userService.getStats().catch(() => ({})),
        dailyStats.getDailyStats(30).catch(() => []),
        getApiUsageSummary().catch(() => null),
        getConnectedUsers().catch(() => null),
        userService.getLeaderboard(10).catch(() => [])
    ]);

    return {
        generatedAt: new Date().toISOString(),
        totals: {
            users: totals.userCount || 0,
            votes: totals.voteCount || 0,
            savedTimeSeconds: totals.totalSavedTime || 0
        },
        daily: daily.map(d => ({
            date: d.date,
            pageViews: d.pageViews || 0,
            apiRequests: d.apiRequests || 0,
            addonRequests: d.addonRequests || 0,
            segmentServes: d.segmentServes || 0
        })),
        apiUsage,
        connectedUsers,
        leaderboard: board.map((u, i) => ({
            rank: i + 1,
            userId: u.userId ? u.userId.substring(0, 8) + '...' : 'anonymous',
            segments: u.segments || 0,
            votes: u.votes || 0,
            savedTimeSeconds: u.savedTime || 0
        }))
    };
}

module.exports = { getAnalytics, getApiUsageSummary, getConnectedUsers };
