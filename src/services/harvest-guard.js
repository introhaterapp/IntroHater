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

const MAX_SHOWS_PER_KEY = 20000; // memory guard; the trip line is 1,000 calls,
                                 // so detection is unaffected at this cap
const MAX_TRACKED_KEYS = 5000;

const state = new Map();   // keyId -> { calls, shows: Map<showId, count> }
const blocked = new Map(); // keyId -> { at, reason, stats }

function trackShow(entry, showId) {
    const current = entry.shows.get(showId);
    if (current) {
        entry.shows.set(showId, current + 1);
    } else if (entry.shows.size < MAX_SHOWS_PER_KEY) {
        entry.shows.set(showId, 1);
    }
}

function entryFor(id) {
    let entry = state.get(id);
    if (!entry) {
        if (state.size >= MAX_TRACKED_KEYS) {
            // Evict the oldest tracked key to stay bounded.
            const oldest = state.keys().next().value;
            if (oldest !== undefined) state.delete(oldest);
        }
        entry = { calls: 0, shows: new Map() };
        state.set(id, entry);
    }
    return entry;
}

function extractShowId(url) {
    if (!url) return null;
    const raw = String(url);
    const path = raw.split('?')[0];
    const m = path.match(/\/segments\/([^/]+)/);
    if (m) {
        let seg = m[1];
        try { seg = decodeURIComponent(seg); } catch { /* keep raw */ }
        const imdb = seg.match(/^(tt\d+)/i);
        if (imdb) return imdb[1].toLowerCase();
        const prefixed = seg.match(/^((?:kitsu|mal|anidb|tvdb):\d+)/i);
        if (prefixed) return prefixed[1].toLowerCase();
        return null;
    }
    // SponsorBlock-style callers pass the ID as a query parameter
    // (?videoID=tt0903747:1:1) instead of in the path.
    const q = raw.split('?')[1];
    if (q) {
        const params = new URLSearchParams(q);
        const vid = params.get('videoID') || params.get('videoId') || params.get('video_id');
        if (vid) {
            const imdb = String(vid).match(/^(tt\d+)/i);
            if (imdb) return imdb[1].toLowerCase();
        }
    }
    return null;
}

// Episode-granular ID extraction for IP buckets. IP tracking counts
// distinct EPISODES (for the singleton share) alongside distinct
// SHOWS (for the walk signature); see looksLikeIpHarvest.
function extractEpisodeId(url) {
    if (!url) return null;
    const raw = String(url);
    const path = raw.split('?')[0];
    const m = path.match(/\/segments\/([^/]+)/);
    let seg = null;
    if (m) {
        seg = m[1];
        try { seg = decodeURIComponent(seg); } catch { /* keep raw */ }
    } else {
        const q = raw.split('?')[1];
        if (q) {
            const params = new URLSearchParams(q);
            seg = params.get('videoID') || params.get('videoId') || params.get('video_id');
        }
    }
    if (!seg) return null;
    const s = String(seg);
    const imdb = s.match(/^(tt\d+(?::\d+:\d+)?)/i);
    if (imdb) return imdb[1].toLowerCase();
    const prefixed = s.match(/^((?:kitsu|mal|anidb|tvdb):\d+(?::\d+)?)/i);
    if (prefixed) return prefixed[1].toLowerCase();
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

function looksLikeHarvest(stats, minCalls = MIN_CALLS) {
    return stats.calls >= minCalls
        && stats.distinctRatio >= MIN_DISTINCT_RATIO
        && stats.singletonShare >= MIN_SINGLETON_SHARE;
}

// IP buckets for callers the key guard cannot see: anonymous public
// reads and the shared built-in public key (every caller of that key
// collapses into one synthetic identity, so abuse hides inside it).
// A lower call floor than keys, but the trip signature is the SHOW
// walk, not raw episode volume: a media server (Jellyfin, Emby) doing
// a library scan queries many episodes of the shows it owns, often
// dozens per show, and comes back to the same library every day.
// That pattern tripped the old episode-granular rule and locked real
// servers out (Dec 2026: ~21k doomed requests per burst from blocked
// Jellyfin servers retrying their scans). A catalog harvester walks
// the other way: hundreds of distinct shows at about one episode
// each. Block only that shape.
const IP_MIN_CALLS = 250;
const IP_MIN_DISTINCT_SHOWS = 50;
const IP_MAX_EPISODES_PER_SHOW = 3;
const ipState = new Map(); // bucketId -> { calls, shows: Map<episodeId, count>, showsMap: Map<showId, count> }

function ipEntryFor(bucketId) {
    let entry = ipState.get(bucketId);
    if (!entry) {
        if (ipState.size >= MAX_TRACKED_KEYS) {
            const oldest = ipState.keys().next().value;
            if (oldest !== undefined) ipState.delete(oldest);
        }
        entry = { calls: 0, shows: new Map(), showsMap: new Map() };
        ipState.set(bucketId, entry);
    }
    return entry;
}

function ipStatsFor(entry) {
    if (!entry || entry.calls === 0) {
        return { calls: 0, distinctShows: 0, distinctEpisodes: 0, distinctRatio: 0, singletonShare: 0, episodesPerShow: 0 };
    }
    let singletons = 0;
    for (const count of entry.shows.values()) {
        if (count === 1) singletons++;
    }
    const distinctEpisodes = entry.shows.size;
    const distinctShows = entry.showsMap.size;
    return {
        calls: entry.calls,
        distinctShows,
        distinctEpisodes,
        distinctRatio: distinctShows ? Math.round((distinctShows / entry.calls) * 1000) / 1000 : 0,
        singletonShare: distinctEpisodes ? Math.round((singletons / distinctEpisodes) * 1000) / 1000 : 0,
        episodesPerShow: distinctShows ? Math.round((distinctEpisodes / distinctShows) * 100) / 100 : 0
    };
}

function looksLikeIpHarvest(stats) {
    return stats.calls >= IP_MIN_CALLS
        && stats.distinctShows >= IP_MIN_DISTINCT_SHOWS
        && stats.episodesPerShow < IP_MAX_EPISODES_PER_SHOW
        && stats.singletonShare >= MIN_SINGLETON_SHARE;
}

function observeIp(ip, url) {
    if (!ip) return;
    const episodeId = extractEpisodeId(url);
    if (!episodeId) return;
    const bucketId = `ip:${ip}`;
    const entry = ipEntryFor(bucketId);
    entry.calls++;
    trackShow(entry, episodeId);
    const showId = extractShowId(url);
    if (showId) {
        const current = entry.showsMap.get(showId);
        if (current) entry.showsMap.set(showId, current + 1);
        else if (entry.showsMap.size < MAX_SHOWS_PER_KEY) entry.showsMap.set(showId, 1);
    }
    if (!blocked.has(bucketId)) {
        const stats = ipStatsFor(entry);
        if (looksLikeIpHarvest(stats)) blockKey(bucketId, stats);
    }
}

function isBlockedIp(ip) {
    if (!ip) return false;
    return blocked.has(`ip:${ip}`);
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
    const entry = entryFor(id);
    entry.calls++;
    trackShow(entry, showId);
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
    ipState.delete(id);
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
            const entry = entryFor(id);
            entry.calls++;
            trackShow(entry, showId);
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
    observeIp,
    isBlockedIp,
    status,
    reset,
    seed,
    extractShowId,
    extractEpisodeId,
    looksLikeHarvest,
    looksLikeIpHarvest,
    ipStatsFor,
    statsFor,
    THRESHOLDS: { MIN_CALLS, MIN_DISTINCT_RATIO, MIN_SINGLETON_SHARE, IP_MIN_CALLS, IP_MIN_DISTINCT_SHOWS, IP_MAX_EPISODES_PER_SHOW },
    _state: state,
    _blocked: blocked,
    _ipState: ipState
};
