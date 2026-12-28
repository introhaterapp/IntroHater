// Duration capture (Phase 0 of the duration-matching spec,
// ~/workspace/introhater-duration-matching/SPEC.md).
//
// Records the real file durations viewers actually play, bucketed per
// episode in the `durationObservations` collection, and validates the
// `sourceDuration` a submitter can attach to a segment. Capture only:
// nothing on the serving path reads this data in Phase 0, and every
// entry point is fire-and-forget so a capture failure can never slow
// or fail a lookup or a submission.
//
// Gated by DURATION_CAPTURE_V1 (read at call time, like the Phase 0
// and Moderation V2 flags). With the flag off, every function here is
// a no-op and behavior is exactly the pre-capture behavior.
const mongoService = require('./mongodb');
const log = require('../utils/logger').skip;

const captureEnabled = () => process.env.DURATION_CAPTURE_V1 === 'true';

const MIN_DURATION_SEC = 120;
const MAX_DURATION_SEC = 14400;
const MAX_BUCKETS = 24;
const NEAREST_BUCKET_SEC = 2;

// The only source labels observations are recorded under (spec-fixed).
const SOURCES = ['stremio-probe', 'emby', 'jellyfin', 'extension', 'kodi', 'mpv', 'submission'];

// A duration is usable only as a finite number inside the plausible
// episode/movie range. Numbers and numeric strings are accepted
// (headers arrive as strings); anything else is dropped, never an
// error: callers proceed without the field.
function validDuration(value) {
    let n = NaN;
    if (typeof value === 'number') n = value;
    else if (typeof value === 'string' && value.trim() !== '') n = Number(value);
    if (!Number.isFinite(n)) return null;
    if (n < MIN_DURATION_SEC || n > MAX_DURATION_SEC) return null;
    return n;
}

// Bucket key: durations are rounded to the nearest 0.5 seconds.
function bucketKey(duration) {
    return Math.round(duration * 2) / 2;
}

// Pure bucket update. Returns the next buckets array, or null when the
// observation must be dropped (bucket cap reached and no bucket within
// NEAREST_BUCKET_SEC). `now` is a Date. Existing bucket objects are
// copied, not mutated.
function applyObservation(buckets, duration, source, now) {
    const key = bucketKey(duration);
    const list = Array.isArray(buckets) ? buckets : [];
    const exact = list.findIndex(b => b && b.duration === key);
    if (exact >= 0) {
        const next = list.slice();
        const b = { ...next[exact] };
        b.count = (b.count || 0) + 1;
        b.lastSeen = now;
        const sources = Array.isArray(b.sources) ? b.sources.slice() : [];
        if (!sources.includes(source)) sources.push(source);
        b.sources = sources;
        next[exact] = b;
        return next;
    }
    if (list.length < MAX_BUCKETS) {
        return list.concat([{ duration: key, count: 1, firstSeen: now, lastSeen: now, sources: [source] }]);
    }
    // At the cap: fold into the nearest bucket within tolerance, else drop.
    let nearest = -1;
    let nearestDist = Infinity;
    list.forEach((b, i) => {
        if (!b || typeof b.duration !== 'number') return;
        const d = Math.abs(b.duration - key);
        if (d < nearestDist) { nearestDist = d; nearest = i; }
    });
    if (nearest < 0 || nearestDist > NEAREST_BUCKET_SEC) return null;
    const next = list.slice();
    const b = { ...next[nearest] };
    b.count = (b.count || 0) + 1;
    b.lastSeen = now;
    const sources = Array.isArray(b.sources) ? b.sources.slice() : [];
    if (!sources.includes(source)) sources.push(source);
    b.sources = sources;
    next[nearest] = b;
    return next;
}

let indexEnsured = false;
async function ensureIndex(col) {
    if (indexEnsured) return;
    indexEnsured = true;
    try { await col.createIndex({ fullId: 1 }, { unique: true }); } catch { /* best effort */ }
}

// Record one observation. Never throws and never blocks the caller on
// failure; returns a promise callers may ignore.
async function recordObservation(fullId, duration, source) {
    try {
        if (!captureEnabled()) return;
        if (!fullId || typeof fullId !== 'string') return;
        if (!SOURCES.includes(source)) return;
        const value = validDuration(duration);
        if (value === null) return;
        const col = await mongoService.getCollection('durationObservations');
        if (!col) return;
        await ensureIndex(col);
        const key = bucketKey(value);
        const now = new Date();
        // Fast path: the bucket already exists, increment it atomically.
        const inc = await col.updateOne(
            { fullId, 'buckets.duration': key },
            { $inc: { 'buckets.$.count': 1 }, $set: { 'buckets.$.lastSeen': now }, $addToSet: { 'buckets.$.sources': source } }
        );
        if (inc && inc.matchedCount) return;
        const doc = await col.findOne({ fullId }, { projection: { buckets: 1 } });
        if (!doc) {
            await col.updateOne(
                { fullId },
                { $setOnInsert: { fullId, buckets: [{ duration: key, count: 1, firstSeen: now, lastSeen: now, sources: [source] }] } },
                { upsert: true }
            );
            return;
        }
        const next = applyObservation(doc.buckets || [], value, source, now);
        if (!next) return; // cap reached, no near bucket: drop the observation
        await col.updateOne({ fullId }, { $set: { buckets: next } });
    } catch (err) {
        log.warn({ err: err.message, fullId, source }, 'duration observation failed (ignored)');
    }
}

// Read path (player v2, SPEC section 6 addition 4): the median of the
// durations recorded for one episode, or null when nothing usable is
// stored. Buckets hold a duration (rounded to 0.5s) and how many
// observations landed in it, so the median of the raw observations is
// the weighted median over buckets. Median, not mean, because the
// observations include wrong-release outliers by construction. Pure
// function; unit tested.
function medianFromBuckets(buckets) {
    if (!Array.isArray(buckets)) return null;
    const entries = buckets
        .filter(b => b && typeof b.duration === 'number' && Number.isFinite(b.duration) && Math.floor(b.count || 0) > 0)
        .map(b => ({ duration: b.duration, count: Math.floor(b.count) }))
        .sort((a, b) => a.duration - b.duration);
    const total = entries.reduce((sum, b) => sum + b.count, 0);
    if (!total) return null;
    // 1-indexed positions of the middle value(s) in the expanded list.
    const midLow = Math.floor((total + 1) / 2);
    const midHigh = Math.floor((total + 2) / 2);
    let seen = 0;
    let low = null;
    let high = null;
    for (const e of entries) {
        seen += e.count;
        if (low === null && seen >= midLow) low = e.duration;
        if (high === null && seen >= midHigh) high = e.duration;
        if (low !== null && high !== null) break;
    }
    return (low + high) / 2;
}

// The stored median duration for one episode (fullId), or null when no
// observations exist. Read-only and never throws: a lookup failure
// answers null so a segment read can never fail on this decoration.
async function getMedianDuration(fullId) {
    try {
        if (!fullId || typeof fullId !== 'string') return null;
        const col = await mongoService.getCollection('durationObservations');
        if (!col) return null;
        const doc = await col.findOne({ fullId }, { projection: { buckets: 1 } });
        if (!doc) return null;
        return medianFromBuckets(doc.buckets);
    } catch (err) {
        log.warn({ err: err.message, fullId }, 'duration median read failed (ignored)');
        return null;
    }
}


// The same medians for a whole list of episodes in one read, for
// callers shaping a season at a time: a round trip per episode
// made those routes pay the database's per-query latency dozens
// of times over. Same never-throws contract; an episode with no
// observations (or a failed read) maps to null.
async function getMedianDurations(fullIds) {
    const out = new Map();
    try {
        const ids = [...new Set((fullIds || []).filter((f) => typeof f === 'string' && f))];
        for (const id of ids) out.set(id, null);
        if (!ids.length) return out;
        const col = await mongoService.getCollection('durationObservations');
        if (!col) return out;
        const docs = await col.find({ fullId: { $in: ids } }, { projection: { buckets: 1, fullId: 1 } }).toArray();
        for (const doc of docs) {
            if (doc && doc.fullId) out.set(doc.fullId, medianFromBuckets(doc.buckets));
        }
        return out;
    } catch (err) {
        log.warn({ err: err.message }, 'duration median batch read failed (ignored)');
        return out;
    }
}

module.exports = {
    captureEnabled,
    validDuration,
    bucketKey,
    applyObservation,
    recordObservation,
    medianFromBuckets,
    getMedianDuration,
    getMedianDurations,
    SOURCES,
    MAX_BUCKETS
};
