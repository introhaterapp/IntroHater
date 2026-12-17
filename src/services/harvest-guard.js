// Harvest guard: stops API keys that sweep the catalog instead of
// serving viewers. The signature is a key whose lookups are almost
// always a brand-new show that is then never queried again (a one-pass
// harvest), at real volume. Legit integrations re-query the same shows
// constantly (every viewer triggers a lookup), so their distinct-show
// ratio stays low and they never trip this.
//
// Counters live in memory and are rebuilt from the apiUsage log at
// boot, so history counts from day one and blocks survive restarts
// (blocks are also persisted to the harvestBlocks collection).
const mongoService = require('./mongodb');
const log = require('../utils/logger').child({ module: 'harvest-guard' });

const MIN_CALLS = 1000;          // below this, nobody gets blocked
const MIN_DISTINCT_RATIO = 0.85; // distinct shows / total calls
const MIN_SINGLETON_SHARE = 0.85; // shows queried exactly once / distinct shows

const state = new Map();   // keyId -> { calls, shows: Map<showId, count> }
const blocked = new Map(); // keyId -> { at, reason, stats }

function extractShowId(url) {
    if (!url) return null;
    const path = String(url).split('?')[0];
    const m = path.match(/\/segments\/([^/]+)/);
    if (!m) return null;
    let seg = m[1];
    try { seg = decodeURIComponent(seg); } catch (e) { /* keep raw */ }
    const imdb = seg.match(/^(tt\d+)/);
    if (imdb) return imdb[1];
    const prefixed = seg.match(/^((?:kitsu|mal|anidb|tvdb):\d+)/);
    if (prefixed) return prefixed[1];
    return null;
}

function statsFor(entry) {
    if (!entry || entry.calls === 0) {
        return { calls: 0, distinctShows: 0, distinctRatio: 0, singletonShare: 0 };
    }
    let singletons = 0;
    for (const count of entry.shows.values()) {
        if (count === 1) singletons++;
    }
    const distinct = entry.shows.size;
    return {
        calls: entry.calls,
        distinctShows: distinct,
        distinctRatio: Math.round((distinct / entry.calls) * 1000) / 1000,
        singletonShare: distinct ? Math.round((singletons / distinct) * 1000) / 1000 : 0
    };
}

function looksLikeHarvest(stats) {
    return stats.calls >= MIN_CALLS
        && stats.distinctRatio >= MIN_DISTINCT_RATIO
        && stats.singletonShare >= MIN_SINGLETON_SHARE;
}

async function persistBlock(keyId, info) {
    try {
        const col = await mongoService.getCollection('harvestBlocks');
        await col.updateOne(
            { keyId },
            { $set: { keyId, at: info.at, reason: info.reason, stats: info.stats } },
            { upsert: true }
        );
    } catch (e) {
        log.error({ err: e.message }, 'harvest-guard: failed to persist block');
    }
}

function blockKey(keyId, stats) {
    const info = {
        at: new Date().toISOString(),
        reason: `Harvest pattern: ${stats.calls} calls across ${stats.distinctShows} distinct shows `
            + `(distinct ratio ${stats.distinctRatio}, ${stats.singletonShare} of shows queried only once).`,
        stats
    };
    blocked.set(keyId, info);
    persistBlock(keyId, info).catch(() => {});
    log.warn({ keyId, ...stats }, 'harvest-guard: API key blocked');
    return info;
}

function observe(keyId, url) {
    if (!keyId) return;
    const showId = extractShowId(url);
    if (!showId) return;
    const id = String(keyId);
    let entry = state.get(id);
    if (!entry) {
        entry = { calls: 0, shows: new Map() };
        state.set(id, entry);
    }
    entry.calls++;
    entry.shows.set(showId, (entry.shows.get(showId) || 0) + 1);
    if (!blocked.has(id)) {
        const stats = statsFor(entry);
        if (looksLikeHarvest(stats)) blockKey(id, stats);
    }
}

function isBlocked(keyId) {
    return blocked.has(String(keyId));
}

function status(keyId) {
    const id = String(keyId);
    const stats = statsFor(state.get(id));
    const block = blocked.get(id);
    return block ? { blocked: true, at: block.at, reason: block.reason, stats } : { blocked: false, stats };
}

async function reset(keyId) {
    const id = String(keyId);
    blocked.delete(id);
    state.delete(id);
    try {
        const col = await mongoService.getCollection('harvestBlocks');
        await col.deleteOne({ keyId: id });
    } catch (e) {
        log.error({ err: e.message }, 'harvest-guard: failed to clear persisted block');
    }
}

// Rebuild counters from the durable apiUsage log and restore blocks.
async function seed() {
    try {
        const blocksCol = await mongoService.getCollection('harvestBlocks');
        const saved = await blocksCol.find({}).toArray();
        for (const b of saved) {
            blocked.set(b.keyId, { at: b.at, reason: b.reason, stats: b.stats });
        }
        const usageCol = await mongoService.getCollection('apiUsage');
        const cursor = usageCol.find({}, { projection: { apiKeyId: 1, endpoint: 1 } });
        for await (const doc of cursor) {
            if (!doc.apiKeyId || !doc.endpoint) continue;
            const showId = extractShowId(doc.endpoint);
            if (!showId) continue;
            const id = String(doc.apiKeyId);
            let entry = state.get(id);
            if (!entry) {
                entry = { calls: 0, shows: new Map() };
                state.set(id, entry);
            }
            entry.calls++;
            entry.shows.set(showId, (entry.shows.get(showId) || 0) + 1);
        }
        let tripped = 0;
        for (const [id, entry] of state) {
            if (!blocked.has(id) && looksLikeHarvest(statsFor(entry))) {
                blockKey(id, statsFor(entry));
                tripped++;
            }
        }
        log.info({ keys: state.size, restoredBlocks: saved.length, newBlocks: tripped }, 'harvest-guard: seeded from usage log');
    } catch (e) {
        log.error({ err: e.message }, 'harvest-guard: seed failed');
    }
}

module.exports = {
    observe,
    isBlocked,
    status,
    reset,
    seed,
    extractShowId,
    looksLikeHarvest,
    statsFor,
    THRESHOLDS: { MIN_CALLS, MIN_DISTINCT_RATIO, MIN_SINGLETON_SHARE },
    _state: state,
    _blocked: blocked
};
