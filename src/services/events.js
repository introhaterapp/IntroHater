// Event-level analytics capture.
//
// dailyStats counts requests per day; apiUsage logs keyed API calls.
// Neither answers the questions that matter for growing the catalog:
// WHAT is being looked up, what MISSES (the coverage demand signal),
// which clients actually play and skip, and what people search for.
// This service records one document per observable event in the
// `events` collection:
//
//   { type, ts, videoId?, client, clientVersion?, auth, keyed,
//     visitor, endpoint?, status?, responseTimeMs?, hit?, sources?,
//     segmentType?, segmentId?, durationSec?, vote?, signal?,
//     query?, results?, referrerHost? }
//
// `sources` (lookup hits only) lists the distinct segment source
// tags of the segments served — INTERNAL ONLY. It exists so the
// owner can see which sources earn their keep in real traffic. It
// must never be copied into any API response: public lookup
// responses carry no source field at all (the routes strip it), and
// the only readout is the admin analytics behind admin auth.
//
// Event types: lookup | skip | play | submit | vote | configure |
// error | search | account.
//
// Privacy shape (same rules as visitor-counts): NO raw IP addresses,
// NO raw user-agent strings, NO API keys, NO config/token values are
// ever stored. A person is represented only by `visitor`, the
// rotating daily HMAC hash from visitor-counts (HMAC-SHA256 keyed by
// TOKEN_SECRET + HST date over the request's actor). The user-agent
// is reduced to a coarse family + version ("Jellyfin 10.10",
// "Chrome 120") and the raw string is discarded. Referrers are
// reduced to their hostname. videoId and search query text are
// content identifiers (what was watched / searched for), not people.
//
// Writes are fire-and-forget: events buffer in memory and flush to
// MongoDB in batches. record() never throws, never returns a promise
// the caller must await, and a failed flush drops the batch silently
// — an analytics failure must never slow or break a real request.
//
// Retention: raw events expire 7 days after they land, via a TTL
// index on ts (owner decision, Dec 30 2026, superseding the Dec 20
// keep-forever call: a rate-limit storm of Jellyfin library scans
// turned per-request 429 rows into some 200 MB and filled the
// database). Error events with status 429 are not stored raw at
// all: they are counted into `dailyEventCounters` (one document per
// day and endpoint) and merged into the day's rollup by rollupDay,
// so the permanent aggregates keep exact 429 counts without the
// raw rows. Daily rollups
// into `dailyEventStats` (see rollupDay) are permanent aggregates:
// totals by type, lookup hit/miss, per-client splits, per-source
// served counts, error counts per endpoint+status, and the day's
// top missed videoIds — so "what
// are people looking up that we don't have" stays a one-query answer
// even before anyone reads the raw events:
//
//   db.dailyEventStats.findOne({ date: '2026-12-20' }).topMisses
//   db.events.find({ type: 'lookup', hit: false, videoId: '...' })

const mongoService = require('./mongodb');
const { hstDateKey, isKeyedRequest } = require('./daily-stats');
const visitorCounts = require('./visitor-counts');

const EVENT_TYPES = ['lookup', 'skip', 'play', 'submit', 'vote', 'configure', 'error', 'search', 'account'];
const CLIENT_TYPES = ['stremio', 'jellyfin', 'emby', 'extension', 'kodi', 'mpv', 'api-direct', 'web', 'unknown'];
const SEGMENT_TYPES = ['Intro', 'Recap', 'Credits', 'Preview', 'Outro', 'Content', 'Poison', 'Filler'];
// The stored segment `source` values that are actual source tags.
// A stored segment's source can also be a contributor identity (a
// user id, a device hash, an API key name — addSkipSegment stores
// source: userId for community submissions). Those are PEOPLE, not
// sources, and events never store person identifiers, so anything
// outside this set collapses to 'community' — the same convention
// getSkipSegment uses for a missing source. Keep in step with
// TRUSTED_SOURCES in skip-service.js.
const SOURCE_TAGS = require('../config/upstream').SOURCE_TAXONOMY;

// Distinct source tags for a set of served segments, sorted for
// stable comparisons. Empty array when nothing was served.
function sourcesForSegments(segments) {
    if (!Array.isArray(segments) || !segments.length) return [];
    const tags = new Set();
    for (const seg of segments) {
        const raw = seg && typeof seg.source === 'string' ? seg.source : null;
        tags.add(raw && SOURCE_TAGS.includes(raw) ? raw : 'community');
    }
    return [...tags].sort();
}
const VIDEO_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,63}$/;
// Raw events expire this long after they land (owner decision,
// Dec 30 2026). Enforced by the TTL index in ensureIndexes.
const EVENT_TTL_SECONDS = 7 * 24 * 60 * 60;
const FLUSH_SIZE = 100;
const FLUSH_MS = 1000;
const TOP_MISSES_LIMIT = 25;

// ---------------------------------------------------------------------------
// Client identification (coarse family + version; raw UA never stored)
// ---------------------------------------------------------------------------

// Reduce a user-agent string to { family, version } with version at
// most major.minor. Returns family 'unknown' for anything unrecognized.
function parseUserAgent(ua) {
    const s = String(ua || '');
    if (!s) return { family: 'unknown', version: null };
    const ver = (re) => {
        const m = s.match(re);
        return m ? m[1] : null;
    };
    if (/kodi/i.test(s)) return { family: 'kodi', version: ver(/Kodi\/(\d+(?:\.\d+)?)/i) };
    if (/jellyfin/i.test(s)) return { family: 'jellyfin', version: ver(/Jellyfin[/ ](\d+(?:\.\d+)?)/i) || ver(/Jellyfin-Server\/(\d+(?:\.\d+)?)/i) };
    if (/emby/i.test(s)) return { family: 'emby', version: ver(/Emby[/ ](\d+(?:\.\d+)?)/i) };
    if (/mpv/i.test(s)) return { family: 'mpv', version: ver(/mpv[/ ](\d+(?:\.\d+)?)/i) };
    if (/stremio/i.test(s)) return { family: 'stremio', version: ver(/Stremio\/(\d+(?:\.\d+)?)/i) };
    if (/lavf|libcurl|okhttp|python-requests|axios|node-fetch|dart:/i.test(s)) return { family: 'api-direct', version: null };
    if (/firefox\//i.test(s)) return { family: 'web', version: ver(/Firefox\/(\d+(?:\.\d+)?)/i) };
    if (/edg\//i.test(s)) return { family: 'web', version: ver(/Edg\/(\d+(?:\.\d+)?)/i) };
    if (/chrome\//i.test(s)) return { family: 'web', version: ver(/Chrome\/(\d+(?:\.\d+)?)/i) };
    if (/safari\//i.test(s)) return { family: 'web', version: ver(/Version\/(\d+(?:\.\d+)?)/i) };
    if (/mozilla/i.test(s)) return { family: 'web', version: null };
    return { family: 'unknown', version: null };
}

// The client family for a request. An explicit x-ih-client header
// from a first-party client wins (whitelisted), then extension
// origins, then the UA family, then the route shape.
function clientFor(req, path) {
    if (!req) return 'unknown';
    const header = req.headers && req.headers['x-ih-client'];
    if (typeof header === 'string' && CLIENT_TYPES.includes(header.toLowerCase())) {
        return header.toLowerCase();
    }
    const origin = (req.headers && (req.headers.origin || '')) || '';
    if (origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://')) return 'extension';
    const { family } = parseUserAgent(req.headers && req.headers['user-agent']);
    if (family !== 'unknown' && family !== 'web') return family;
    if (path && /^\/[^/]+\/(manifest\.json|stream\/|catalog\/|meta\/)/.test(path)) return 'stremio';
    if (family === 'web') return 'web';
    if (path && path.startsWith('/api/')) return 'api-direct';
    return 'unknown';
}

function clientVersionFor(req) {
    if (!req) return null;
    const header = req.headers && req.headers['x-ih-client-version'];
    if (typeof header === 'string' && /^[0-9][0-9A-Za-z.+-]{0,15}$/.test(header)) return header;
    return parseUserAgent(req.headers && req.headers['user-agent']).version;
}

// How the request authenticated, in dataset-friendly terms. 'key' is a
// real per-user API key; 'public-key' the built-in public client key;
// 'anonymous' the synthetic keyless public-read identity; 'debrid' a
// debrid-derived contributor identity; 'device' the extension device
// identity; 'session' an OIDC login; 'keyless' nothing at all.
function authModeFor(req) {
    if (!req) return 'keyless';
    const key = req.apiKey;
    if (key && key._id) {
        if (String(key._id).startsWith('public_key_')) return 'public-key';
        if (key.isPublicAnonymous) return 'anonymous';
        return 'key';
    }
    if (key && key.isPublicAnonymous) return 'anonymous';
    if (req.userId) return 'debrid';
    if (req.headers && req.headers['x-device-id']) return 'device';
    if (req.oidc && typeof req.oidc.isAuthenticated === 'function' && req.oidc.isAuthenticated()) return 'session';
    return 'keyless';
}

// The visitor hash for a request, or null when no actor can be
// derived. Keyed requests group under their key id; everyone else
// uses visitor-counts' actor (addon config segment, or IP+UA) — the
// raw actor is HMAC'd here and never stored.
function visitorFor(req, path, date = new Date()) {
    if (!req) return null;
    let actor = null;
    if (isKeyedRequest(req)) actor = 'key:' + req.apiKey._id;
    else if (req.userId) actor = 'user:' + req.userId;
    else actor = visitorCounts.actorFor('GET', path || '', req);
    if (!actor) return null;
    return visitorCounts.visitorHash(actor, hstDateKey(date));
}

// The daily visitor hash for a caller-supplied actor (used by flows
// whose identity does not travel in the request, e.g. the one-time
// token in /api/track/skip). Same scheme as visitorFor.
function visitorHashForActor(actor, date = new Date()) {
    if (!actor) return null;
    return visitorCounts.visitorHash(actor, hstDateKey(date));
}

// Collapse the dynamic segments of a request path (IMDb ids, config
// blobs, tokens, numeric ids) so error events aggregate per route
// instead of per URL. Pure and deliberately conservative.
function normalizeEndpointPath(path) {
    if (typeof path !== 'string' || !path) return null;
    const out = path.split('/').map(seg => {
        if (/^tt\d/.test(seg)) return ':id';
        if (/^\d+$/.test(seg)) return ':id';
        if (/^[A-Za-z0-9_-]{24,}$/.test(seg)) return ':id';
        return seg;
    }).join('/');
    return out.slice(0, 80);
}

function referrerHostFor(req) {
    const ref = req && req.headers && (req.headers.referer || req.headers.referrer);
    if (!ref) return null;
    try {
        return new URL(ref).hostname || null;
    } catch {
        return null;
    }
}

// ---------------------------------------------------------------------------
// Sanitization — the ONLY way an event document is built. Whitelist
// fields, validate shapes, and never copy anything else off the input
// (so a caller can never leak an IP, UA, or key into the collection
// by accident).
// ---------------------------------------------------------------------------

function cleanVideoId(value) {
    return typeof value === 'string' && VIDEO_ID_PATTERN.test(value) ? value : null;
}

function cleanShortString(value, max, pattern) {
    if (typeof value !== 'string') return null;
    const v = value.trim().slice(0, max);
    return pattern.test(v) ? v : null;
}

function sanitizeEvent(input) {
    if (!input || typeof input !== 'object') return null;
    if (!EVENT_TYPES.includes(input.type)) return null;

    const doc = { type: input.type, ts: input.ts instanceof Date ? input.ts : new Date() };

    const videoId = cleanVideoId(input.videoId);
    if (videoId) doc.videoId = videoId;

    doc.client = CLIENT_TYPES.includes(input.client) ? input.client : 'unknown';
    const version = cleanShortString(input.clientVersion, 16, /^[0-9][0-9A-Za-z.+-]*$/);
    if (version) doc.clientVersion = version;

    doc.auth = typeof input.auth === 'string' && /^[a-z-]{3,12}$/.test(input.auth) ? input.auth : 'keyless';
    doc.keyed = input.keyed === true;

    if (typeof input.visitor === 'string' && /^[0-9a-f]{32}$/.test(input.visitor)) doc.visitor = input.visitor;

    const endpoint = cleanShortString(input.endpoint, 80, /^\/[A-Za-z0-9/:._-]*$/);
    if (endpoint) doc.endpoint = endpoint;

    if (Number.isInteger(input.status) && input.status >= 100 && input.status <= 599) doc.status = input.status;
    if (typeof input.responseTimeMs === 'number' && Number.isFinite(input.responseTimeMs) && input.responseTimeMs >= 0) {
        doc.responseTimeMs = Math.round(input.responseTimeMs);
    }
    if (typeof input.hit === 'boolean') doc.hit = input.hit;

    // Lookup hits only, whitelist values only: a caller can never
    // land a contributor identity (or anything else) in the sources
    // field — unknown values are dropped, and misses carry no field.
    if (input.type === 'lookup' && input.hit === true && Array.isArray(input.sources)) {
        const sources = [...new Set(input.sources.filter(s => SOURCE_TAGS.includes(s)))].sort().slice(0, SOURCE_TAGS.length);
        if (sources.length) doc.sources = sources;
    }

    if (SEGMENT_TYPES.includes(input.segmentType)) doc.segmentType = input.segmentType;
    const segmentId = cleanShortString(input.segmentId, 64, /^[A-Za-z0-9_-]+$/);
    if (segmentId) doc.segmentId = segmentId;
    if (typeof input.durationSec === 'number' && Number.isFinite(input.durationSec) && input.durationSec >= 0 && input.durationSec <= 86400) {
        doc.durationSec = Math.round(input.durationSec * 100) / 100;
    }

    if (input.vote === 'up' || input.vote === 'down' || input.vote === 'report') doc.vote = input.vote;
    const signal = cleanShortString(input.signal, 32, /^[a-z0-9-]+$/);
    if (signal) doc.signal = signal;

    if (input.type === 'search' && typeof input.query === 'string' && input.query.trim()) {
        doc.query = input.query.trim().slice(0, 120);
        if (Number.isInteger(input.results) && input.results >= 0) doc.results = input.results;
    }

    const refHost = cleanShortString(input.referrerHost, 120, /^[A-Za-z0-9.-]+$/);
    if (refHost) doc.referrerHost = refHost;

    return doc;
}

// ---------------------------------------------------------------------------
// Buffered fire-and-forget writes
// ---------------------------------------------------------------------------

let buffer = [];
let flushTimer = null;
let indexesEnsured = false;
// Rate-limit (429) error tallies, keyed `${date}|${endpoint}`.
// 429s arrive in storms (a client scanning a whole library past
// the rate limit) and carry no per-request signal worth a raw row,
// so they are counted here and flushed into `dailyEventCounters`
// alongside the event batches; rollupDay merges the counts into
// the day's errors and errorsByEndpoint.
let rateLimitTally = new Map();

function tallyRateLimit(doc) {
    const key = `${hstDateKey(doc.ts)}|${doc.endpoint || 'unknown'}`;
    rateLimitTally.set(key, (rateLimitTally.get(key) || 0) + 1);
}

function tallySize() {
    let n = 0;
    for (const v of rateLimitTally.values()) n += v;
    return n;
}

// The index set is deliberately small: every index is paid for in
// database space against the Atlas cap, and the mass-delete bloat
// of Dec 30 2026 showed a fat index set can outweigh the data.
//   { type, ts }     the nightly behavior pass and error reads
//                    slice by type inside a time window.
//   { videoId, type, ts }
//                    automod's plays-in-the-last-7-days count for
//                    one episode.
//   { ts } + TTL     rollupDay's per-day range scans, and the 7-day
//                    raw-event expiry itself.
// The old { visitor, ts } index is gone: nothing reads events by
// visitor (the field is still stored for the day a readout wants
// it), and the old plain { ts } index is superseded by the TTL
// one. Legacy indexes are not removed by createIndex; the arm115
// deploy dropped them by name.
async function ensureIndexes(col) {
    if (indexesEnsured) return;
    indexesEnsured = true;
    try {
        await col.createIndex({ type: 1, ts: -1 });
        await col.createIndex({ videoId: 1, type: 1, ts: -1 });
        await col.createIndex({ ts: 1 }, { expireAfterSeconds: EVENT_TTL_SECONDS });
    } catch {
        // Index creation is best-effort; writes must not depend on it.
    }
}

async function flush() {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    const batch = buffer;
    buffer = [];
    const tally = rateLimitTally;
    rateLimitTally = new Map();
    if (batch.length) {
        try {
            const col = await mongoService.getCollection('events');
            if (col) {
                await ensureIndexes(col);
                await col.insertMany(batch, { ordered: false });
            }
        } catch {
            // Dropped on purpose: analytics never breaks the product.
        }
    }
    if (tally.size) {
        try {
            const counters = await mongoService.getCollection('dailyEventCounters');
            if (counters) {
                await Promise.all([...tally.entries()].map(([key, count]) => {
                    const sep = key.indexOf('|');
                    return counters.updateOne(
                        { _id: key },
                        {
                            $inc: { count },
                            $setOnInsert: { date: key.slice(0, sep), endpoint: key.slice(sep + 1), status: 429 }
                        },
                        { upsert: true }
                    );
                }));
            }
        } catch {
            // Best-effort like the events themselves: a lost tally
            // undercounts a day's 429s, it never breaks a request.
        }
    }
}

function scheduleFlush() {
    if (buffer.length + tallySize() >= FLUSH_SIZE) {
        flush();
        return;
    }
    if (!flushTimer) {
        flushTimer = setTimeout(() => { flushTimer = null; flush(); }, FLUSH_MS);
        if (flushTimer.unref) flushTimer.unref();
    }
}

// Record one event. Synchronous and total: any bad input or internal
// failure is swallowed. Callers pass content fields; request-derived
// fields are filled by recordFromRequest.
function record(input) {
    try {
        const doc = sanitizeEvent(input);
        if (!doc) return;
        if (doc.type === 'error' && doc.status === 429) {
            tallyRateLimit(doc);
            scheduleFlush();
            return;
        }
        buffer.push(doc);
        scheduleFlush();
    } catch {
        // Never throw into a request path.
    }
}

// Record an event whose client/auth/visitor/referrer fields come
// from the live request. `fields` carries the content (type, videoId,
// hit, ...). path is the app-level path captured before routing.
function recordFromRequest(fields, req, path) {
    try {
        record({
            ...fields,
            client: fields.client || clientFor(req, path),
            clientVersion: fields.clientVersion !== undefined ? fields.clientVersion : clientVersionFor(req),
            auth: fields.auth || authModeFor(req),
            keyed: fields.keyed !== undefined ? fields.keyed : isKeyedRequest(req),
            visitor: fields.visitor !== undefined ? fields.visitor : visitorFor(req, path),
            referrerHost: fields.referrerHost !== undefined ? fields.referrerHost : referrerHostFor(req)
        });
    } catch {
        // Never throw into a request path.
    }
}

// ---------------------------------------------------------------------------
// Daily rollup — permanent aggregates in `dailyEventStats`
// ---------------------------------------------------------------------------

// Pure summarizer over one day's raw events, so the rollup shape is
// unit-testable without a database.
function summarizeDay(events, date) {
    const summary = {
        date,
        lookups: 0, lookupHits: 0, lookupMisses: 0,
        skips: 0, skipSeconds: 0,
        plays: 0, submits: 0, votes: 0, configures: 0,
        searches: 0, accounts: 0, errors: 0,
        byClient: {},
        bySource: {},
        errorsByEndpoint: {},
        missCounts: {}
    };
    const clientBucket = (client) => {
        if (!summary.byClient[client]) {
            summary.byClient[client] = { lookups: 0, hits: 0, misses: 0, skips: 0, plays: 0 };
        }
        return summary.byClient[client];
    };

    for (const e of events || []) {
        const bucket = clientBucket(e.client || 'unknown');
        switch (e.type) {
            case 'lookup':
                summary.lookups++;
                bucket.lookups++;
                if (e.hit) {
                    summary.lookupHits++;
                    bucket.hits++;
                    // One count per source per lookup served: a lookup
                    // whose response mixed two sources credits both.
                    for (const src of e.sources || []) {
                        summary.bySource[src] = (summary.bySource[src] || 0) + 1;
                    }
                }
                else {
                    summary.lookupMisses++;
                    bucket.misses++;
                    if (e.videoId) summary.missCounts[e.videoId] = (summary.missCounts[e.videoId] || 0) + 1;
                }
                break;
            case 'skip':
                summary.skips++;
                bucket.skips++;
                if (typeof e.durationSec === 'number') summary.skipSeconds += e.durationSec;
                break;
            case 'play':
                summary.plays++;
                bucket.plays++;
                break;
            case 'submit': summary.submits++; break;
            case 'vote': summary.votes++; break;
            case 'configure': summary.configures++; break;
            case 'search': summary.searches++; break;
            case 'account': summary.accounts++; break;
            case 'error': {
                summary.errors++;
                const key = `${e.endpoint || 'unknown'}|${e.status || 0}`;
                summary.errorsByEndpoint[key] = (summary.errorsByEndpoint[key] || 0) + 1;
                break;
            }
            default: break;
        }
    }

    summary.skipSeconds = Math.round(summary.skipSeconds * 100) / 100;
    summary.hitRate = summary.lookups ? Math.round((summary.lookupHits / summary.lookups) * 10000) / 10000 : null;
    summary.topMisses = Object.entries(summary.missCounts)
        .map(([videoId, misses]) => ({ videoId, misses }))
        .sort((a, b) => b.misses - a.misses)
        .slice(0, TOP_MISSES_LIMIT);
    delete summary.missCounts;
    summary.errorsByEndpoint = Object.entries(summary.errorsByEndpoint)
        .map(([key, count]) => {
            const [endpoint, status] = key.split('|');
            return { endpoint, status: Number(status), count };
        })
        .sort((a, b) => b.count - a.count);
    return summary;
}

// HST is a fixed UTC-10 (no DST), so an HST day is [10:00Z, next 10:00Z).
function hstDayRange(dateKey) {
    const start = new Date(`${dateKey}T10:00:00.000Z`);
    return { start, end: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
}

async function rollupDay(dateKey) {
    const col = await mongoService.getCollection('events');
    if (!col) return null;
    const { start, end } = hstDayRange(dateKey);
    // Project only the fields summarizeDay reads: a full day is tens of
    // thousands of events, and hauling whole documents off Atlas made a
    // single rollup take ~90s at Dec 2026 volume.
    const events = await col.find(
        { ts: { $gte: start, $lt: end } },
        { projection: { _id: 0, type: 1, ts: 1, client: 1, hit: 1, sources: 1, videoId: 1, durationSec: 1, endpoint: 1, status: 1 } }
    ).toArray();
    const summary = summarizeDay(events, dateKey);
    // Merge the day's counted-not-stored 429s (see tallyRateLimit):
    // the rollup must read exactly as if those rejections had been
    // raw rows, so the error totals and per-endpoint buckets are
    // identical either way.
    const countersCol = await mongoService.getCollection('dailyEventCounters');
    if (countersCol) {
        const counters = await countersCol.find({ date: dateKey }).toArray();
        if (counters.length) {
            const byKey = new Map(summary.errorsByEndpoint.map(e => [`${e.endpoint}|${e.status}`, e]));
            for (const c of counters) {
                const count = c.count || 0;
                if (!count) continue;
                summary.errors += count;
                const key = `${c.endpoint || 'unknown'}|429`;
                if (byKey.has(key)) byKey.get(key).count += count;
                else byKey.set(key, { endpoint: c.endpoint || 'unknown', status: 429, count });
            }
            summary.errorsByEndpoint = [...byKey.values()].sort((a, b) => b.count - a.count);
        }
    }
    const rollups = await mongoService.getCollection('dailyEventStats');
    if (rollups) {
        await rollups.updateOne(
            { date: dateKey },
            { $set: { ...summary, rolledUpAt: new Date() } },
            { upsert: true }
        );
    }
    return summary;
}

// Roll up today and yesterday (both can still be receiving events
// when a reader asks). Cheap at current volume and idempotent.
async function rollupRecent() {
    const today = hstDateKey();
    const yesterday = hstDateKey(new Date(Date.now() - 24 * 60 * 60 * 1000));
    await flush();
    await rollupDay(yesterday).catch(() => null);
    await rollupDay(today).catch(() => null);
}

let rollupTimer = null;
function startRollupTimer() {
    if (rollupTimer) return;
    rollupTimer = setInterval(() => { rollupRecent().catch(() => {}); }, 60 * 60 * 1000);
    if (rollupTimer.unref) rollupTimer.unref();
}

// The analytics-facing read: per-day rollups for the last `days`
// days, plus top misses merged across the last 7 days. Today and
// yesterday are refreshed in the BACKGROUND: awaiting the rollup on
// this read path made /api/admin/analytics hang for minutes once
// daily event volume grew (each rollup pulls a full day of raw
// events), so the page serves the last completed rollups and the
// hourly timer plus this refresh keep them current.
let summaryRollupInFlight = false;
async function getEventSummary(days = 30) {
    startRollupTimer();
    if (!summaryRollupInFlight) {
        summaryRollupInFlight = true;
        rollupRecent()
            .catch(() => {})
            .finally(() => { summaryRollupInFlight = false; });
    }
    const col = await mongoService.getCollection('dailyEventStats');
    if (!col) return { days: [], topMisses7d: [] };
    const docs = await col.find({}).sort({ date: -1 }).limit(days).toArray();

    const merged = {};
    for (const d of docs.slice(0, 7)) {
        for (const m of d.topMisses || []) merged[m.videoId] = (merged[m.videoId] || 0) + m.misses;
    }
    const topMisses7d = Object.entries(merged)
        .map(([videoId, misses]) => ({ videoId, misses }))
        .sort((a, b) => b.misses - a.misses)
        .slice(0, TOP_MISSES_LIMIT);

    return {
        days: docs.map(d => ({
            date: d.date,
            lookups: d.lookups || 0,
            lookupHits: d.lookupHits || 0,
            lookupMisses: d.lookupMisses || 0,
            hitRate: d.hitRate !== undefined ? d.hitRate : null,
            skips: d.skips || 0,
            skipSeconds: d.skipSeconds || 0,
            plays: d.plays || 0,
            submits: d.submits || 0,
            votes: d.votes || 0,
            configures: d.configures || 0,
            searches: d.searches || 0,
            accounts: d.accounts || 0,
            errors: d.errors || 0,
            byClient: d.byClient || {},
            bySource: d.bySource || {},
            errorsByEndpoint: d.errorsByEndpoint || [],
            topMisses: d.topMisses || []
        })),
        topMisses7d
    };
}

module.exports = {
    EVENT_TYPES,
    CLIENT_TYPES,
    SOURCE_TAGS,
    sourcesForSegments,
    parseUserAgent,
    clientFor,
    clientVersionFor,
    authModeFor,
    visitorFor,
    visitorHashForActor,
    normalizeEndpointPath,
    referrerHostFor,
    sanitizeEvent,
    record,
    recordFromRequest,
    flush,
    summarizeDay,
    hstDayRange,
    rollupDay,
    getEventSummary,
    EVENT_TTL_SECONDS,
    _buffer: () => buffer,
    _rateLimitTally: () => rateLimitTally
};
