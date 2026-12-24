// Aggregations behind GET /api/admin/analytics (admin session only).
// Everything here reads data the app already records: the apiUsage
// event log (one row per API-key request), the addon token store
// (lastUsed per connected user), the user stats, and the dailyStats
// counters. Nothing is written by this service.

const mongoService = require('./mongodb');
const harvestGuard = require('./harvest-guard');
const userService = require('./user-service');
const dailyStats = require('./daily-stats');
const liveActivity = require('./live-activity');
const visitorCounts = require('./visitor-counts');
const eventsService = require('./events');
const installsService = require('./installs');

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

    const distinctKeys = async since => {
        const rows = await col.aggregate([
            { $match: { timestamp: { $gte: since } } },
            { $group: { _id: '$apiKeyId' } },
            { $count: 'n' }
        ]).toArray();
        return rows.length ? rows[0].n : 0;
    };
    const [activeKeys7d, activeKeys30d] = await Promise.all([
        distinctKeys(new Date(now - 7 * DAY_MS)),
        distinctKeys(since30)
    ]);

    return {
        total,
        last24h,
        last7d,
        last30d,
        activeKeys7d,
        activeKeys30d,
        perDay: perDay.map(d => ({ date: d._id, calls: d.calls })),
        topEndpoints: topEndpoints.map(d => ({ endpoint: d._id, calls: d.calls })),
        topKeys
    };
}

async function getConnectedUsers() {
    const col = await mongoService.getCollection('tokens');
    if (!col) return null;
    // NOTE: the tokens collection's lastUsed only stamps token
    // creation/refresh, not addon activity, so it cannot support
    // "active user" windows. The honest signals are the token count
    // itself and, going forward, the daily addonRequests counter.
    const total = await col.countDocuments({});
    return { total };
}

// Plain-language read of a key's usage shape. Facts only: the
// thresholds separate "swept the catalog once" from "steady service".
function readPattern(d) {
    if (d.exportCalls > 0) {
        return 'Uses the bulk export endpoint as well as per-show lookups.';
    }
    const sweepRatio = d.calls ? d.distinctPaths / d.calls : 0;
    if (sweepRatio > 0.85 && d.activeDays <= 60) {
        return 'One-pass sweep pattern: almost every call is a new show, compressed into a short window. Looks like a catalog harvest rather than an ongoing service.';
    }
    if (d.activeDays >= 90) {
        return 'Steady long-running usage over many days with repeat lookups. Looks like a live service integration serving its own users.';
    }
    return 'Light or mixed usage; no strong pattern either way.';
}

async function getKeyDeepDive(limit = 5) {
    const col = await mongoService.getCollection('apiUsage');
    if (!col) return [];
    const keysCol = await mongoService.getCollection('apiKeys');
    const top = await col.aggregate([
        { $group: { _id: '$apiKeyId', calls: { $sum: 1 } } },
        { $sort: { calls: -1 } },
        { $limit: limit }
    ]).toArray();

    const out = [];
    for (const t of top) {
        const match = { apiKeyId: t._id };
        const [rangeRows, statusRows, pathRows, dayRows, exportCalls, avgRows, perDayRows, hourRows, endpointRows, keyDoc] = await Promise.all([
            col.aggregate([{ $match: match }, { $group: { _id: null, first: { $min: '$timestamp' }, last: { $max: '$timestamp' } } }]).toArray(),
            col.aggregate([{ $match: match }, { $group: { _id: '$statusCode', n: { $sum: 1 } } }]).toArray(),
            col.aggregate([{ $match: match }, { $group: { _id: '$endpoint' } }, { $count: 'n' }]).toArray(),
            col.aggregate([
                { $match: match },
                { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$timestamp' } } } },
                { $count: 'n' }
            ]).toArray(),
            col.countDocuments({ apiKeyId: t._id, endpoint: /export|\/changes/ }),
            col.aggregate([{ $match: match }, { $group: { _id: null, avg: { $avg: '$responseTime' } } }]).toArray(),
            col.aggregate([
                { $match: { apiKeyId: t._id, timestamp: { $gte: new Date(Date.now() - 14 * DAY_MS) } } },
                { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$timestamp' } }, calls: { $sum: 1 } } },
                { $sort: { _id: 1 } }
            ]).toArray(),
            col.aggregate([
                { $match: match },
                { $group: { _id: { $hour: '$timestamp' }, n: { $sum: 1 } } }
            ]).toArray(),
            col.aggregate([
                { $match: match },
                { $group: { _id: '$endpoint', calls: { $sum: 1 } } },
                { $sort: { calls: -1 } },
                { $limit: 5 }
            ]).toArray(),
            keysCol ? keysCol.findOne({ _id: t._id }).catch(() => null) : Promise.resolve(null)
        ]);

        const hours = new Array(24).fill(0);
        for (const h of hourRows) hours[h._id] = h.n;
        const statuses = {};
        for (const s of statusRows) statuses[s._id] = s.n;

        const dive = {
            id: keyDoc ? String(keyDoc._id) : null,
            name: (keyDoc && keyDoc.name) || 'Unnamed key',
            keyCreated: keyDoc && keyDoc.createdAt ? new Date(keyDoc.createdAt).toISOString().slice(0, 10) : null,
            scopes: (keyDoc && (keyDoc.scopes || keyDoc.permissions)) || [],
            calls: t.calls,
            firstSeen: rangeRows.length ? rangeRows[0].first : null,
            lastSeen: rangeRows.length ? rangeRows[0].last : null,
            activeDays: dayRows.length ? dayRows[0].n : 0,
            distinctPaths: pathRows.length ? pathRows[0].n : 0,
            exportCalls,
            avgResponseMs: avgRows.length && avgRows[0].avg ? Math.round(avgRows[0].avg) : null,
            statuses,
            perDay14: perDayRows.map(d => ({ date: d._id, calls: d.calls })),
            hourHistogramUTC: hours,
            topEndpoints: endpointRows.map(d => ({ endpoint: d._id, calls: d.calls }))
        };
        dive.read = readPattern(dive);
        dive.harvest = keyDoc ? harvestGuard.status(String(keyDoc._id)) : { blocked: false, stats: null };
        out.push(dive);
    }
    return out;
}

async function getAnalytics() {
    const [totals, daily, apiUsage, connectedUsers, board, keyDeepDive, dailyVisitors, monthlyVisitors, eventSummary, installStats] = await Promise.all([
        userService.getStats().catch(() => ({})),
        dailyStats.getDailyStats(30).catch(() => []),
        getApiUsageSummary().catch(() => null),
        getConnectedUsers().catch(() => null),
        userService.getLeaderboard(10).catch(() => []),
        getKeyDeepDive(5).catch(() => []),
        visitorCounts.getDailyVisitorCounts(30).catch(() => ({})),
        visitorCounts.getMonthlyVisitorCount().catch(() => 0),
        eventsService.getEventSummary(30).catch(() => ({ days: [], topMisses7d: [] })),
        installsService.getInstallStats().catch(() => ({ total: 0, weeklyActive: 0, byClient: [] }))
    ]);

    return {
        generatedAt: new Date().toISOString(),
        live: liveActivity.snapshot(),
        totals: {
            users: totals.userCount || 0,
            votes: totals.voteCount || 0,
            savedTimeSeconds: totals.totalSavedTime || 0
        },
        daily: daily.map(d => ({
            date: d.date,
            pageViews: d.pageViews || 0,
            apiRequests: d.apiRequests || 0,
            apiRequestsKeyed: d.apiRequestsKeyed || 0,
            apiRequestsKeyless: d.apiRequestsKeyless || 0,
            addonRequests: d.addonRequests || 0,
            addonRequestsKeyed: d.addonRequestsKeyed || 0,
            addonRequestsKeyless: d.addonRequestsKeyless || 0,
            segmentServes: d.segmentServes || 0,
            uniqueVisitors: dailyVisitors[d.date] || 0
        })),
        keylessVisitorsThisMonth: monthlyVisitors,
        events: eventSummary,
        installs: installStats,
        apiUsage,
        connectedUsers,
        keyDeepDive,
        leaderboard: board.map((u, i) => ({
            rank: i + 1,
            userId: u.userId ? u.userId.substring(0, 8) + '...' : 'anonymous',
            segments: u.segments || 0,
            votes: u.votes || 0,
            savedTimeSeconds: u.savedTime || 0
        }))
    };
}

module.exports = { getAnalytics, getApiUsageSummary, getConnectedUsers, getKeyDeepDive, readPattern };
