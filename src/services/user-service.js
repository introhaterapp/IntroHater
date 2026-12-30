const userRepository = require('../repositories/user.repository');
const skipRepository = require('../repositories/skip.repository');
const log = require('../utils/logger').users;


let initPromise = null;

async function ensureInit() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
        try {
            log.info('Initializing Database-Only User Service...');
            await userRepository.ensureInit();
        } catch (e) {
            log.error({ err: e }, 'Init Error');
        }
    })();
    return initPromise;
}


ensureInit();




async function getUserStats(userId) {
    await ensureInit();
    return await userRepository.findByUserId(userId);
}


async function addWatchHistory(userId, item) {
    await ensureInit();
    let stats = await getUserStats(userId);
    if (!stats) {
        stats = { userId, segments: 0, votes: 0, votedVideos: [], watchHistory: [], lastUpdated: new Date().toISOString() };
    }

    if (!stats.watchHistory) stats.watchHistory = [];

    
    const existingIndex = stats.watchHistory.findIndex(h => h.videoId === item.videoId);
    if (existingIndex > -1) {
        stats.watchHistory.splice(existingIndex, 1);
    }

    stats.watchHistory.unshift({
        ...item,
        timestamp: new Date().toISOString()
    });

    if (stats.watchHistory.length > 50) {
        stats.watchHistory = stats.watchHistory.slice(0, 50);
    }

    
    if (item.skip && item.skip.end > item.skip.start) {
        const saved = item.skip.end - item.skip.start;
        await incrementSavedTime(userId, saved);
    }

    return await updateUserStats(userId, { watchHistory: stats.watchHistory });
}


async function updateUserStats(userId, updates) {
    await ensureInit();

    try {
        // Make sure a first-time contributor gets a record (with a
        // firstSeen timestamp) before the update branches below run —
        // some of them upsert:false and would otherwise drop the update.
        const existingUser = await userRepository.findByUserId(userId);
        if (!existingUser) {
            await userRepository.updateOne(
                { userId },
                {
                    $setOnInsert: {
                        userId,
                        firstSeen: new Date().toISOString(),
                        segments: 0,
                        votes: 0,
                        votedVideos: [],
                        watchHistory: [],
                        savedTime: 0
                    }
                },
                { upsert: true }
            );
        }


        if (updates.votes && updates.videoId) {
            const videoId = updates.videoId;
            const voteVal = updates.votes;

            await userRepository.updateOne(
                { userId, votedVideos: { $ne: videoId } },
                {
                    $inc: { votes: voteVal },
                    $addToSet: { votedVideos: videoId },
                    $set: { lastUpdated: new Date().toISOString() }
                },
                { upsert: false }
            );

            
            const exists = await userRepository.findByUserId(userId);
            if (!exists) {
                await userRepository.updateOne(
                    { userId },
                    {
                        $setOnInsert: { userId, segments: 0, votes: voteVal, votedVideos: [videoId] },
                        $set: { lastUpdated: new Date().toISOString() }
                    },
                    { upsert: true }
                );
            }
            delete updates.votes;
            delete updates.videoId;
        }

        
        // Segment counts are increments: every submit door calls
        // with { segments: 1 } per accepted submission. This used
        // to fall through to the generic $set at the bottom and
        // reset the counter to 1 on every submission (arm108).
        if (typeof updates.segments === 'number') {
            await userRepository.updateOne(
                { userId },
                {
                    $inc: { segments: updates.segments },
                    $set: { lastUpdated: new Date().toISOString() }
                },
                { upsert: true }
            );
            delete updates.segments;
        }

        if (updates.savedTime && updates.isIncrement) {
            await userRepository.updateOne(
                { userId },
                {
                    $inc: { savedTime: updates.savedTime },
                    $set: { lastUpdated: new Date().toISOString() }
                },
                { upsert: true }
            );
            delete updates.savedTime;
            delete updates.isIncrement;
        }

        
        if (Object.keys(updates).length > 0) {
            await userRepository.updateOne(
                { userId },
                { $set: { ...updates, lastUpdated: new Date().toISOString() } },
                { upsert: true }
            );
        }
        return await getUserStats(userId);
    } catch (e) {
        log.error({ err: e.message }, 'Update Error');
        return null;
    }
}


async function getLeaderboard(limit = 10, sortBy = 'votes') {
    await ensureInit();
    return await userRepository.getLeaderboard(limit, sortBy);
}


async function getStats() {
    await ensureInit();
    const userCount = await userRepository.countDocuments();
    const agg = await userRepository.getStatsAggregation();
    const voteCount = agg[0] ? agg[0].totalVotes : 0;

    const globalStats = await userRepository.findGlobalStats();
    const totalSavedTime = globalStats ? (globalStats.totalSavedTime || 0) : 0;

    return { userCount, voteCount, totalSavedTime };
}


async function incrementSavedTime(userId, duration) {
    if (!duration || duration <= 0) return;
    await ensureInit();

    
    await userRepository.incrementGlobalSavedTime(duration);

    
    if (userId && userId !== 'anonymous' && userId !== 'null') {
        await updateUserStats(userId, { savedTime: duration, isIncrement: true });
    }
}




async function getUserToken(userId) {
    await ensureInit();
    return await userRepository.findTokenByUserId(userId);
}


async function storeUserToken(userId, token, timestamp, nonce) {
    await ensureInit();
    let entry = {
        userId,
        token,
        timestamp,
        nonce,
        lastUsed: new Date().toISOString()
    };

    const existing = await userRepository.findTokenByUserId(userId);
    entry.createdAt = existing ? existing.createdAt : new Date().toISOString();
    await userRepository.upsertToken(userId, entry);

    return entry;
}

// The public contributor board (arm108). Segment counts come from
// the segment store's own attribution (segments.contributors),
// which covers every submit door; the users collection only ever
// counted web submissions, and its counter was broken besides.
// Account records still supply votes and display names. Accounts
// with votes but no attributed segments appear with an honest 0.
function buildBoardRows(counts, userDocs, sortBy = 'segments') {
    const byId = new Map();
    for (const c of counts || []) {
        byId.set(c.userId, { userId: c.userId, segments: c.segments || 0, votes: 0, name: null });
    }
    for (const d of userDocs || []) {
        const row = byId.get(d.userId);
        if (row) {
            row.votes = d.votes || 0;
            row.name = d.displayName || null;
        } else if ((d.votes || 0) > 0) {
            byId.set(d.userId, { userId: d.userId, segments: 0, votes: d.votes, name: d.displayName || null });
        }
    }
    const rows = [...byId.values()];
    const other = sortBy === 'segments' ? 'votes' : 'segments';
    rows.sort((a, b) => (b[sortBy] - a[sortBy]) || (b[other] - a[other]) || String(a.userId).localeCompare(String(b.userId)));
    return rows;
}

// The board has always shown a shortened ID. Keep the shape per
// identity class: debrid hashes show their first 8 characters,
// keyed identities keep their class prefix (dev:, partner:), and
// auth subjects show the numeric tail rather than the provider
// word.
function formatContributorId(userId) {
    const id = String(userId || '');
    if (!id) return 'anonymous';
    const bar = id.lastIndexOf('|');
    if (bar > -1) return id.slice(bar + 1, bar + 9) + '...';
    const colon = id.indexOf(':');
    if (colon > -1 && colon < 10) return id.slice(0, colon + 1) + id.slice(colon + 1, colon + 9) + '...';
    return id.slice(0, 8) + '...';
}

async function getContributorBoard() {
    await ensureInit();
    const counts = await skipRepository.aggregateContributorCounts();
    const [contributorDocs, topVoters] = await Promise.all([
        userRepository.findByUserIds(counts.map(c => c.userId)),
        userRepository.getLeaderboard(200, 'votes')
    ]);
    return buildBoardRows(counts, [...contributorDocs, ...topVoters]);
}

module.exports = {
    getUserStats,
    updateUserStats,
    addWatchHistory,
    getLeaderboard,
    getContributorBoard,
    buildBoardRows,
    formatContributorId,
    getStats,
    getUserToken,
    storeUserToken,
    incrementSavedTime
};
