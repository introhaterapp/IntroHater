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

module.exports = {
    captureEnabled,
    validDuration,
    bucketKey,
    applyObservation,
    recordObservation,
    SOURCES,
    MAX_BUCKETS
};
