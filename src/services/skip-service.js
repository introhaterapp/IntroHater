const skipRepository = require('../repositories/skip.repository');
const segmentSummaryRepository = require('../repositories/segment-summary.repository');
const { foldShowSegmentRows, summarizeEpisodeSegments, docHasSeriesSkip, summaryEpisodesFromFold } = require('../utils/segment-summary');
const { computeCoverage, parseEpisodeKey } = require('../utils/coverage');
const cacheRepository = require('../repositories/cache.repository');
const axios = require('axios');
const catalogService = require('./catalog');
const { ANIME_TS, INTRO_LOOKUP, MEDIA_LOOKUP, SEGMENTS } = require('../config/constants');
const wsTicker = require('./ws-ticker');
const log = require('../utils/logger').skip;
const { parseFullId } = require('../utils/validate');

// Phase 0 (containment) feature flags — see SPEC-PHASE0.md. Read at call
// time so tests and ops can toggle them per process; production sets
// them in .env.production. With a flag off, behavior is the legacy
// behavior exactly.
const softDeleteV2 = () => process.env.SOFT_DELETE_V2 === 'true';
const validationV2 = () => process.env.VALIDATION_V2 === 'true';
const mergeV2 = () => process.env.MERGE_V2 === 'true';
// Moderation V2 (consensus moderation): read at call time like the
// Phase 0 flags. When on, held segments are invisible to readers and
// serving is consensus-gated by src/services/consensus.js — a lone
// segment can no longer shadow an agreeing cluster (the Dec 23, 2026
// Stranger Things S4E1 incident).
const moderationV2 = () => process.env.MODERATION_V2 === 'true';
const consensus = require('./consensus');
const moderationV2Svc = require('./moderation-v2');
const absenceAssertions = require('./absence-assertions');
const durationObs = require('./duration-observations');
// Read-path fallback (Dec 21): when on, an episode-level local miss on
// the API read routes runs the same fallback chain getSkipSegment uses
// and hydrates the database with whatever it finds.
const fallbackOnRead = () => process.env.FALLBACK_ON_READ === 'true';

const isDeletedSegment = (s) => !!(s && s.deletedAt);

// Segments a reader may see under the active Phase 0 flags. Soft-deleted
// segments (WS2) are invisible to every read path when SOFT_DELETE_V2
// is on; series-wide submissions held for review (WS3) are invisible
// while VALIDATION_V2 is on.
function visibleSegments(segments) {
    let out = segments;
    if (softDeleteV2()) out = (out || []).filter(s => !isDeletedSegment(s));
    if (validationV2()) out = (out || []).filter(s => !s.heldSeries);
    // Moderation V2: segments held by the sanity rules, by source
    // reputation, by the nightly behavior pass, or as conflict losers
    // are invisible while the flag is on.
    if (moderationV2()) out = (out || []).filter(s => !s.held);
    // Auto-moderation quarantine (Loop 6): a quarantined segment is
    // hidden from every read path until an admin reverts the action.
    out = (out || []).filter(s => !s.quarantined);
    return out;
}

// The full read gate: visibility first, then (Moderation V2) the
// consensus pick per (episode, type). Every read path and every
// catalog bake of served data goes through this so the baked copy
// can never disagree with what the consensus would serve.
function serveSegments(segments) {
    const visible = visibleSegments(segments);
    if (!moderationV2()) return visible;
    return consensus.selectServedSegments(visible);
}

// WS3: a submission that fails the shared validation rules. Human doors
// surface it as a 400; automated writers treat it as a skip (null).
class SegmentValidationError extends Error {
    constructor(message) {
        super(message);
        this.name = 'SegmentValidationError';
        this.isValidationError = true;
    }
}

// WS3: the one validation path for every write door (SPEC-PHASE0.md).
// Returns the normalized { fullId, start, end, label } or throws a
// SegmentValidationError. Rules and constants live in
// src/config/constants.js (SEGMENTS).
function validateSegmentSubmission({ fullId, start, end, label }) {
    if (typeof fullId !== 'string' || !SEGMENTS.ID_PATTERN.test(fullId)) {
        throw new SegmentValidationError('Invalid videoId format');
    }
    if (typeof start !== 'number' || typeof end !== 'number' ||
        !Number.isFinite(start) || !Number.isFinite(end)) {
        throw new SegmentValidationError('start and end must be numbers');
    }
    if (start < 0 || end <= start || end > SEGMENTS.DURATION.MAX_END) {
        throw new SegmentValidationError('Invalid segment times');
    }
    let cleanLabel = label == null ? 'Intro' : String(label).trim();
    if (SEGMENTS.LABEL_ALIASES[cleanLabel]) cleanLabel = SEGMENTS.LABEL_ALIASES[cleanLabel];
    if (!SEGMENTS.LABELS.includes(cleanLabel)) {
        throw new SegmentValidationError(`Unknown segment label: ${label}`);
    }
    const duration = end - start;
    const maxDuration = cleanLabel === 'Credits' ? SEGMENTS.DURATION.MAX_CREDITS : SEGMENTS.DURATION.MAX;
    if (duration < SEGMENTS.DURATION.MIN || duration > maxDuration) {
        throw new SegmentValidationError(
            `Segment duration must be ${SEGMENTS.DURATION.MIN}-${maxDuration}s for ${cleanLabel}`);
    }
    return { fullId, start, end, label: cleanLabel };
}

// Write origins for addSkipSegment (WS2/WS3). Only server code sets
// these; route handlers never read an origin from request data. The
// automated origins are subject to the soft-delete tombstone check.
const AUTOMATED_ORIGINS = ['importer', 'fallback', 'chapter'];

// Intersection-over-union for two timed segments. Boundary-tolerance
// checks (±1s / ±2s) are evadable by jittering one boundary past the
// tolerance; IoU measures the overlap itself, so a shifted copy of
// the same segment still scores high.
function segmentIoU(a, b) {
    const inter = Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
    const union = Math.max(a.end, b.end) - Math.min(a.start, b.start);
    return union > 0 ? inter / union : 0;
}


let initPromise = null;

async function ensureInit() {
    if (initPromise) return initPromise;

    initPromise = (async () => {
        try {
            log.info('Initializing Database-Only Storage...');
            await skipRepository.ensureInit();
            await cacheRepository.ensureInit();
        } catch (e) {
            log.error({ err: e }, 'Init Error');
        }
    })();

    return initPromise;
}


ensureInit();

// ---------------------------------------------------------------------------
// Read cache (Loop 2, performance). Lookup traffic is heavily repetitive
// (integrations poll the same episodes) and every uncached read costs
// three Atlas round trips, which is the ~200ms p50 floor measured in the
// events data. Shaped results are cached for 60s; writes through this
// module invalidate the affected episode and series entries, and the
// TTL bounds anything invalidated elsewhere (e.g. moderation routes
// writing via the repository directly).
// ---------------------------------------------------------------------------
const READ_CACHE_TTL_MS = 60 * 1000;
const READ_CACHE_MAX = 20000;
const readCache = new Map();

function readCacheGet(fullId) {
    const hit = readCache.get(fullId);
    if (!hit) return undefined;
    if (Date.now() - hit.at > READ_CACHE_TTL_MS) {
        readCache.delete(fullId);
        return undefined;
    }
    // Hand out a copy so a caller can never mutate the cached array.
    return JSON.parse(JSON.stringify(hit.value));
}

function readCacheSet(fullId, value) {
    if (readCache.size >= READ_CACHE_MAX) {
        const drop = Math.ceil(READ_CACHE_MAX / 4);
        let i = 0;
        for (const key of readCache.keys()) {
            readCache.delete(key);
            if (++i >= drop) break;
        }
    }
    readCache.set(fullId, { at: Date.now(), value: JSON.parse(JSON.stringify(value)) });
}

function invalidateReadCache(fullId) {
    if (!fullId) return;
    const id = String(fullId).trim();
    readCache.delete(id);
    readCache.delete(id + '|info');
    const parsed = parseEpisodeId(id);
    const seriesId = parsed ? parsed.seriesId : id;
    readCache.delete(seriesId);
    readCache.delete(seriesId + '|info');
    for (const key of [...readCache.keys()]) {
        if (key.startsWith(seriesId + ':')) readCache.delete(key);
    }
}

// Serve info (arm107): attach consensus.serveInfoForSegment's
// confidence and submissionCount to an already-served segment
// array. The served array itself is produced by the exact pre-arm107
// path (baked catalog first, source documents second); this pass
// only ADDS the two fields, matched against the stored documents:
// each served segment is compared with the clusters of stored
// segments in its own document (the episode doc for episode
// segments, the series doc for seriesSkip segments, the segment's
// own episode doc on series reads), and the cluster it overlaps
// (2s tolerance for the serve-time rounding) sets its
// submissionCount. Baked catalog entries hold segments merged at
// bake time, and bakes can be stale relative to the documents in
// either direction, so counts are never computed from the served
// array itself. A served segment with no stored counterpart
// (bake-only or fallback-sourced) gets the singleton count. Any
// failure attaches singleton info instead of failing the read.
async function attachServeInfoFromDocs(fullId, served) {
    const applyInfo = (seg, cluster) => {
        const info = consensus.serveInfoForSegment(seg, cluster);
        seg.confidence = info.confidence;
        seg.submissionCount = info.submissionCount;
    };
    try {
        const cleanId = String(fullId).trim();
        const parts = cleanId.split(':');
        const isKitsu = cleanId.startsWith('kitsu:');
        const imdbId = isKitsu ? parts.slice(0, 2).join(':') : parts[0];
        const isSeriesRequest = parts.length < 3;

        const groups = [];
        const addGroup = (docFullId, segments, kind) => {
            if (Array.isArray(segments) && segments.length) groups.push({ fullId: docFullId, segments, kind });
        };
        if (isSeriesRequest) {
            const docs = await skipRepository.findBySeriesId(imdbId);
            for (const doc of docs || []) {
                if (doc) addGroup(doc.fullId, doc.segments, 'episode');
            }
            const seriesDoc = await skipRepository.findByFullId(imdbId).catch(() => null);
            if (seriesDoc && !groups.some(g => g.fullId === seriesDoc.fullId)) {
                addGroup(seriesDoc.fullId, seriesDoc.segments, 'series');
            }
        } else {
            const episodeDoc = await skipRepository.findByFullId(cleanId).catch(() => null);
            if (episodeDoc) addGroup(cleanId, episodeDoc.segments, 'episode');
            const seriesDoc = await skipRepository.findByFullId(imdbId).catch(() => null);
            if (seriesDoc) addGroup(imdbId, seriesDoc.segments, 'series');
        }

        const clustered = groups.map(g => {
            const byLabel = new Map();
            for (const s of g.segments) {
                if (!s || s.deletedAt || s.deleted) continue;
                const label = s.label || 'Intro';
                if (!byLabel.has(label)) byLabel.set(label, []);
                byLabel.get(label).push(s);
            }
            const clusters = new Map();
            for (const [label, group] of byLabel) clusters.set(label, consensus.clusterSegments(group));
            return { fullId: g.fullId, kind: g.kind, clusters };
        });

        for (const seg of served) {
            if (!seg) continue;
            const label = seg.label || 'Intro';
            let candidates = seg.seriesSkip
                ? clustered.filter(g => g.kind === 'series')
                : clustered.filter(g => g.kind === 'episode' && g.fullId === seg.videoId);
            if (!candidates.length && !seg.seriesSkip) {
                candidates = clustered.filter(g => g.kind === 'episode');
            }
            let best = null;
            for (const g of candidates) {
                for (const cluster of g.clusters.get(label) || []) {
                    const hit = cluster.some(m => m.start <= seg.end + 2 && seg.start <= m.end + 2);
                    if (hit && (!best || cluster.length > best.length)) best = cluster;
                }
            }
            applyInfo(seg, best || [seg]);
        }
    } catch (err) {
        log.warn({ err: err && err.message, fullId }, 'Serve info attach failed; serving singleton info');
        for (const seg of served) {
            if (seg) applyInfo(seg, [seg]);
        }
    }
    return served;
}

async function getSegments(fullId, opts = {}) {
    const cleanId = String(fullId).trim();
    // The serve-info variant (arm107) is a separate cache entry: the
    // public read routes ask for it, internal consumers do not, and
    // neither may ever see the other's shape.
    const withInfo = !!(opts && opts.withInfo);
    const cacheKey = withInfo ? cleanId + '|info' : cleanId;
    const cached = readCacheGet(cacheKey);
    if (cached !== undefined) return cached;
    const segments = await getSegmentsUncached(cleanId, { withInfo });
    readCacheSet(cacheKey, segments);
    return segments;
}

async function getSegmentsUncachedBase(fullId, opts = {}) {
    await ensureInit();

    const cleanId = String(fullId).trim();
    let segments = [];


    const parts = cleanId.split(':');
    let imdbId, epKey, isSeriesRequest;

    if (cleanId.startsWith('kitsu:')) {
        imdbId = parts.slice(0, 2).join(':');
        isSeriesRequest = parts.length < 3;
        epKey = !isSeriesRequest ? parts[2] : null;
    } else {
        imdbId = parts[0];
        isSeriesRequest = parts.length < 3;
        epKey = !isSeriesRequest ? `${parts[1]}:${parts[2]}` : null;
    }

    let seriesDocPromise = null;

    try {

        const media = await catalogService.getShowByImdbId(imdbId);

        if (media && media.episodes) {
            if (isSeriesRequest) {

                for (const key in media.episodes) {
                    if (media.episodes[key].segments) {
                        const epSegments = media.episodes[key].segments.map(s => ({ ...s, videoId: `${imdbId}:${key}` }));
                        segments.push(...epSegments);
                    }
                }
            } else if (media.episodes[epKey] && media.episodes[epKey].segments) {

                segments = media.episodes[epKey].segments.map(s => ({ ...s, videoId: cleanId }));
            }

            if (segments.length > 0) {

                return mergeSegments(serveSegments(segments));
            }
        }


        if (isSeriesRequest) {
            const docs = await skipRepository.findBySeriesId(imdbId);
            const segmentsByEp = {};
            docs.forEach(doc => {
                if (doc.segments) {
                    const epSegments = doc.segments.map(s => ({ ...s, videoId: doc.fullId }));
                    segments.push(...epSegments);

                    const dParts = doc.fullId.split(':');
                    if (dParts.length >= 3) {
                        const dEpKey = `${dParts[1]}:${dParts[2]}`;
                        // Bake the served set, not the raw doc, so a
                        // re-bake can never resurrect a segment the
                        // read gate would not serve.
                        segmentsByEp[dEpKey] = serveSegments(
                            doc.segments.map(s => ({ ...s, videoId: doc.fullId })));
                    }
                }
            });


            if (Object.keys(segmentsByEp).length > 0) {
                catalogService.bakeShowSegments(imdbId, segmentsByEp).catch(() => { });
            }
        } else {

            // Episode doc and series doc are independent reads — fetch
            // them in parallel instead of paying two round trips in
            // sequence (Loop 2).
            const episodeFetch = skipRepository.findByFullId(cleanId);
            seriesDocPromise = !isSeriesRequest
                ? skipRepository.findByFullId(imdbId)
                : Promise.resolve(null);
            const doc = await episodeFetch;
            if (doc && doc.segments) {
                segments = doc.segments.map(s => ({ ...s, videoId: cleanId }));
            }
        }


        if (!isSeriesRequest) {
            const seriesDoc = await seriesDocPromise;
            if (seriesDoc && seriesDoc.segments) {
                const seriesSkips = seriesDoc.segments.filter(s => s.seriesSkip);
                if (seriesSkips.length > 0) {
                    const formatted = seriesSkips.map(s => ({ ...s, videoId: cleanId }));
                    segments = [...segments, ...formatted];
                }
            }
        }

    } catch (e) {
        log.error({ err: e.message }, 'Retrieval Error');
        return [];
    }

    return mergeSegments(serveSegments(segments));
}

// The serve-info variant (arm107): the base serve runs exactly as
// it always has, then the two fields are attached from the stored
// documents (see attachServeInfoFromDocs). Only the public read
// routes ask for this variant; it is cached under its own key.
async function getSegmentsUncached(fullId, opts = {}) {
    const served = await getSegmentsUncachedBase(fullId, opts);
    if (opts && opts.withInfo && Array.isArray(served) && served.length) {
        await attachServeInfoFromDocs(fullId, served);
    }
    return served;
}

// After a moderation change, re-bake the episode's catalog entry from
// the repository document so catalog-served reads reflect the change
// immediately (the baked copy otherwise survives until a re-bake).
// Mirrors what addSkipSegment stores via registerShow: the merged,
// read-visible segment list for the episode.
async function refreshCatalogEpisode(fullId) {
    try {
        const parts = String(fullId).split(':');
        if (parts.length < 3) return;
        invalidateReadCache(fullId);
        const doc = await skipRepository.findByFullId(fullId);
        if (!doc || !doc.segments) return;
        const fresh = mergeSegments(serveSegments(doc.segments.map(s => ({ ...s, videoId: fullId }))));
        await catalogService.registerShow(fullId, fresh.length, fresh);
    } catch (e) {
        log.warn({ err: e.message, fullId }, 'Catalog refresh after moderation failed');
    }
}


function mergeSegments(segments) {
    if (!segments || segments.length === 0) return [];

    const processed = segments.map(seg => ({
        ...seg,
        start: Math.round(seg.start),
        end: Math.round(seg.end)
    }));

    if (!mergeV2()) {
        const sorted = [...processed].sort((a, b) => {
            if (a.videoId < b.videoId) return -1;
            if (a.videoId > b.videoId) return 1;
            return a.start - b.start;
        });

        const merged = [];
        let current = sorted[0];

        for (let i = 1; i < sorted.length; i++) {
            const next = sorted[i];
            if (current.videoId !== next.videoId) {
                merged.push(current);
                current = next;
                continue;
            }
            if (next.start <= (current.end + 1)) {
                current.end = Math.max(current.end, next.end);
                if (next.label === 'Intro' && current.label !== 'Intro') {
                    current.label = 'Intro';
                }
            } else {
                merged.push(current);
                current = next;
            }
        }
        merged.push(current);
        return merged;
    }

    // WS4 (MERGE_V2): segments merge only within the same label AND the
    // same verified class. A recap can no longer fuse into an intro,
    // and an unverified segment can no longer contaminate a verified
    // one at read time. Same-label, same-class overlaps and touches
    // merge exactly as before.
    const groupOf = (s) => `${s.videoId}|${s.label || 'Intro'}|${s.verified === true ? 'v' : 'u'}`;
    const sorted = [...processed].sort((a, b) => {
        if (a.videoId < b.videoId) return -1;
        if (a.videoId > b.videoId) return 1;
        if (groupOf(a) < groupOf(b)) return -1;
        if (groupOf(a) > groupOf(b)) return 1;
        return a.start - b.start;
    });

    const merged = [];
    let current = sorted[0];

    for (let i = 1; i < sorted.length; i++) {
        const next = sorted[i];
        if (groupOf(current) !== groupOf(next)) {
            merged.push(current);
            current = next;
            continue;
        }
        if (next.start <= (current.end + 1)) {
            current.end = Math.max(current.end, next.end);
        } else {
            merged.push(current);
            current = next;
        }
    }
    merged.push(current);

    // Present in the legacy order (video, then start) for readers.
    merged.sort((a, b) => {
        if (a.videoId < b.videoId) return -1;
        if (a.videoId > b.videoId) return 1;
        return a.start - b.start;
    });
    return merged;
}

async function getContributorBreakdown(userId) {
    await ensureInit();
    try {
        const rows = await skipRepository.getContributorBreakdown(userId);
        const byLabel = {};
        let total = 0;
        let verified = 0;
        const seriesRoots = new Set();
        for (const row of rows || []) {
            const label = row._id || 'Intro';
            byLabel[label] = (byLabel[label] || 0) + (row.count || 0);
            total += row.count || 0;
            verified += row.verified || 0;
            for (const fullId of row.fullIds || []) {
                seriesRoots.add(String(fullId).split(':')[0]);
            }
        }
        return { byLabel, total, verified, showsContributed: seriesRoots.size };
    } catch (e) {
        log.error({ err: e.message }, 'getContributorBreakdown error');
        return { byLabel: {}, total: 0, verified: 0, showsContributed: 0 };
    }
}

async function getSegmentCount() {
    await ensureInit();
    try {
        const result = await skipRepository.getGlobalStats();
        return result[0]?.total || 0;
    } catch {
        return 0;
    }
}

async function getAllSegments() {
    await ensureInit();
    const allDocs = await skipRepository.find({});
    const map = {};
    allDocs.forEach(d => map[d.fullId] = d.segments);
    return map;
}

async function getRecentSegments(limit = 20) {
    await ensureInit();
    try {
        return await skipRepository.getRecentSegments(limit);
    } catch (e) {
        log.error({ err: e.message }, 'getRecentSegments error');
        return [];
    }
}



// In-memory memo of failed MAL mapping attempts. A failed mapping is
// deliberately NOT written to the persistent cache (an outage must
// not poison it), but re-attempting the mapping on every request
// while the metadata service is down would tax every miss lookup
// with the failure latency. Ten minutes, then it retries.
const malFailureMemo = new Map();
const MAL_FAILURE_RETRY_MS = 10 * 60 * 1000;

// Title comparison for the MAL mapping. The Jikan search below used
// to take the first hit for the show's name, which attached an
// unrelated anime's timings to live-action shows (AniSkip is an anime
// database; a name collision is all it took). A mapping is only
// accepted when a result's canonical or English title matches the
// Cinemeta show name exactly after normalization (case, punctuation,
// parenthesized qualifiers and diacritics ignored).
function normalizeTitleForMatch(value) {
    if (!value) return '';
    return String(value)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\([^)]*\)/g, ' ')
        .replace(/[^a-z0-9]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function malEntryMatchesName(entry, normalizedName) {
    if (!entry || !normalizedName) return false;
    const candidates = [];
    if (entry.title) candidates.push(entry.title);
    if (entry.title_english) candidates.push(entry.title_english);
    if (Array.isArray(entry.titles)) {
        for (const t of entry.titles) {
            if (t && t.title && (t.type === 'Default' || t.type === 'English')) {
                candidates.push(t.title);
            }
        }
    }
    return candidates.some(c => normalizeTitleForMatch(c) === normalizedName);
}

function findMalMatch(jikanData, name) {
    const entries = Array.isArray(jikanData?.data) ? jikanData.data : [];
    const normalizedName = normalizeTitleForMatch(name);
    if (!normalizedName) return null;
    return entries.find(e => e && e.mal_id && malEntryMatchesName(e, normalizedName)) || null;
}

// arm143 (audit C1): the year half of the MAL mapping guard. The
// title-exact and Animation-genre checks cannot separate a work
// from a same-titled adaptation in another medium: the 2023
// live-action One Piece carries the anime's exact title, and in
// January 2026 this mapping attached MAL 21 (the 1999 anime) to it,
// after which the fallback chain and a bulk import wrote the
// anime's whole episode grid under the live-action show's IMDb ID.
// A candidate whose premiere year sits in a different era than the
// show's own year is a different work that shares a name, not this
// show's anime entry: the mapping is refused, and the refusal is
// logged rather than written silently. Unknown years on either
// side never refuse (the mapping predates this guard for shows
// whose records carry no year).
const MAL_MATCH_MAX_YEAR_GAP = 3;

function premiereYearOf(value) {
    if (value === null || value === undefined) return null;
    const m = String(value).match(/(?:19|20)\d{2}/);
    return m ? parseInt(m[0], 10) : null;
}

function malEntryYear(entry) {
    if (!entry) return null;
    if (Number.isFinite(entry.year)) return entry.year;
    return premiereYearOf(entry.aired && entry.aired.from) || premiereYearOf(entry.year);
}

function malMatchYearConsistent(showYearValue, entry) {
    const showYear = premiereYearOf(showYearValue);
    const entryYear = malEntryYear(entry);
    if (showYear === null || entryYear === null) return true;
    return Math.abs(showYear - entryYear) <= MAL_MATCH_MAX_YEAR_GAP;
}

async function getMalId(imdbId) {
    const cleanId = String(imdbId).trim();


    if (cleanId.startsWith('kitsu:')) {
        return await getMalIdFromKitsu(cleanId);
    }

    const entry = await cacheRepository.getCacheEntry(`mal:${cleanId}`);
    if (entry) return entry.value;

    const failedAt = malFailureMemo.get(cleanId);
    if (failedAt && (Date.now() - failedAt) < MAL_FAILURE_RETRY_MS) return null;

    try {
        const metaRes = await axios.get(`https://v3-cinemeta.strem.io/meta/series/${imdbId}.json`, { timeout: 5000 });
        const meta = metaRes.data?.meta;
        const name = meta?.name;
        if (!name) {
            // Definitive "no such show": cache the miss so the mapping
            // is not re-attempted on every chain. A failed request
            // (below) is NOT cached — an outage must not poison it.
            await cacheRepository.setCache(`mal:${cleanId}`, null, NEGATIVE_CACHE_TTL_MS);
            return null;
        }

        // AniSkip only catalogues anime, so the MAL mapping is only
        // legitimate for animated series. Cinemeta carries the genre
        // list; without Animation the show cannot be an AniSkip title
        // and any Jikan name hit would be a collision with an
        // unrelated anime. Cache the negative so non-anime shows do
        // not re-derive this on every read.
        const genres = meta.genres || meta.genre || [];
        const isAnimated = Array.isArray(genres)
            && genres.some(g => String(g).trim().toLowerCase() === 'animation');
        if (!isAnimated) {
            await cacheRepository.setCache(`mal:${cleanId}`, null, NEGATIVE_CACHE_TTL_MS);
            return null;
        }

        log.debug({ name }, 'Searching MAL ID');
        const jikanRes = await axios.get(`https://api.jikan.moe/v4/anime?q=${encodeURIComponent(name)}&type=tv&limit=10`, { timeout: 5000 });

        const match = findMalMatch(jikanRes.data, name);
        if (match && !malMatchYearConsistent(meta.year, match)) {
            // Refused, not silent: a same-titled work from another
            // era is not this show's anime entry (arm143, audit C1).
            log.warn({ imdbId, name, malId: match.mal_id, showYear: meta.year, entryYear: malEntryYear(match) }, 'MAL mapping refused: candidate premiered in a different era than the show');
            await cacheRepository.setCache(`mal:${cleanId}`, null, NEGATIVE_CACHE_TTL_MS);
            return null;
        }
        if (match) {
            const malId = match.mal_id;
            log.debug({ imdbId, name, malId }, 'Mapped to MAL ID');
            await cacheRepository.setCache(`mal:${cleanId}`, malId);
            return malId;
        }
        // No result title matched the show name: not an AniSkip title
        // (or not under this name). Cache the negative the same way a
        // confirmed mapping is cached.
        await cacheRepository.setCache(`mal:${cleanId}`, null, NEGATIVE_CACHE_TTL_MS);
    } catch (e) {
        if (malFailureMemo.size > 5000) malFailureMemo.clear();
        malFailureMemo.set(cleanId, Date.now());
        log.error({ imdbId, err: e.message }, 'MAL ID mapping failed');
    }
    return null;
}

async function getMalIdFromKitsu(kitsuId) {
    const entry = await cacheRepository.getCacheEntry(`mal:${kitsuId}`);
    if (entry) return entry.value;

    const idOnly = kitsuId.split(':')[1];
    if (!idOnly) return null;

    try {
        log.info({ kitsuId }, 'Fetching MAL mapping from Kitsu API');
        const url = `https://kitsu.io/api/edge/anime/${idOnly}/mappings?filter[external_site]=myanimelist/anime`;
        const res = await axios.get(url, { headers: { 'Accept': 'application/vnd.api+json' }, timeout: 5000 });

        const malMapping = res.data?.data?.[0];
        if (malMapping?.attributes?.externalId) {
            const malId = malMapping.attributes.externalId;
            log.info({ kitsuId, malId }, 'Found MAL ID via Kitsu mapping');
            await cacheRepository.setCache(`mal:${kitsuId}`, malId);
            return malId;
        }


        const metaRes = await axios.get(`https://v3-cinemeta.strem.io/meta/anime/${kitsuId}.json`, { timeout: 5000 });
        const name = metaRes.data?.meta?.name;
        if (name) {
            log.info({ name }, 'Searching MAL ID by anime name');
            const jikanRes = await axios.get(`https://api.jikan.moe/v4/anime?q=${encodeURIComponent(name)}&type=tv&limit=10`, { timeout: 5000 });
            const match = findMalMatch(jikanRes.data, name);
            if (match) {
                await cacheRepository.setCache(`mal:${kitsuId}`, match.mal_id);
                return match.mal_id;
            }
        }
    } catch (e) {
        log.error({ kitsuId, err: e.message }, 'Kitsu mapping failed');
    }

    await cacheRepository.setCache(`mal:${kitsuId}`, null, NEGATIVE_CACHE_TTL_MS);
    return null;
}

// Upstream segment lookups (on-demand fetches from external segment
// databases, whose results are imported through the normal write
// path) live in a private module that is not part of this
// repository: src/services/private/fallback.impl.js. When it is
// absent, reads serve local data only and the lookup functions
// below report misses.
const fallbackImpl = (() => {
    try {
        const path = require('path');
        const fs = require('fs');
        const implPath = path.join(__dirname, 'private', 'fallback.impl.js');
        if (!fs.existsSync(implPath)) return null;
        const Module = require('module');
        const filename = path.join(__dirname, 'fallback.impl.js');
        const m = new Module(filename, module);
        m.filename = filename;
        m.paths = Module._nodeModulePaths(__dirname);
        m._compile(fs.readFileSync(implPath, 'utf8'), filename);
        return m.exports;
    } catch {
        return null;
    }
})();

async function fetchFallbackSegments(fullId) {
    if (!fallbackImpl || typeof fallbackImpl.fetchFallbackSegments !== 'function') return [];
    return fallbackImpl.fetchFallbackSegments(fullId, { parseEpisodeId, getMalId, cacheRepository, axios, config: { ANIME_TS, INTRO_LOOKUP, MEDIA_LOOKUP } });
}

async function fetchMediaLookupDetailed(imdbId, season, episode) {
    if (!fallbackImpl || typeof fallbackImpl.fetchMediaLookupDetailed !== 'function') {
        return { segments: null, skippedNullEnd: 0, mismatch: false };
    }
    return fallbackImpl.fetchMediaLookupDetailed(imdbId, season, episode, { cacheRepository, axios, config: { ANIME_TS, INTRO_LOOKUP, MEDIA_LOOKUP } });
}

async function fetchMediaLookup(imdbId, season, episode) {
    const { segments } = await fetchMediaLookupDetailed(imdbId, season, episode);
    return segments;
}




// Parse an episode-level ID into its fallback lookup parts. Series and
// bare-movie IDs return null: the fallback chain is per-episode, and
// series/movie polling must never trigger it.
function parseEpisodeId(fullId) {
    const parsed = parseFullId(fullId);
    if (!parsed || !parsed.isEpisode) return null;
    return { imdbId: parsed.seriesId, season: parsed.season, episode: parsed.episode };
}


// Import a fallback result set into the skips collection through the
// normal write path (validation, tombstones, duplicate checks all
// apply; origin 'fallback' is what makes the segments land verified).
async function importFallbackSegments(fullId, found, awaitImports) {
    for (const s of found) {
        const p = addSkipSegment(fullId, s.start, s.end, s.label, s.source || 'fallback', false, { origin: 'fallback' }).catch(() => { });
        if (awaitImports) await p;
    }
}

// How long a read request waits for the fallback chain before it
// answers with the local (empty) result. The chain keeps running in
// the background after the deadline: its cache writes and imports
// still land, so the next request for the episode is a local hit.
// Upstream sources have hung for minutes on a dead connection, and a
// read must never wait on that.
const FALLBACK_READ_DEADLINE_MS = 12000;

// Negative cache entries (confirmed upstream absences) expire after
// a day, so an episode the upstream later gains data for is
// re-checked instead of staying blind forever (F15).
const NEGATIVE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

// Read path for the API routes. Local first; on an episode-level miss
// with FALLBACK_ON_READ on, run the fallback chain once, hydrate the
// database with whatever it finds, and serve the freshly stored set
// through the same shaping as any local read. With the flag off this
// is exactly getSegments.
const UPSTREAM_CONFIG = require('../config/upstream');
const PERMISSION_GATED_PROVENANCE = new Set(UPSTREAM_CONFIG.PERMISSION_GATED || []);

// The communityOnly read view: segments whose provenance is
// permission-gated (the gated list lives in the private
// configuration) are excluded. Everything else is our own community
// data or data served under open licenses with attribution.
// Applied to the locally served set only; the upstream fallback
// chain never runs for this view.
function communitySubmittedOnly(segments) {
    return (segments || []).filter(s => !PERMISSION_GATED_PROVENANCE.has(String((s && s.source) || '').toLowerCase()));
}

// Partner views: named, per-integrator read views that return only
// segments from an allowlist of sources (the lists live in the
// private configuration). Everything in a partner view is
// incremental to what that integrator already serves from other
// datasets. Like communityOnly, the upstream fallback chain never
// runs for a partner view.
function partnerViewOnly(segments, partner) {
    const views = UPSTREAM_CONFIG.PARTNER_VIEWS || {};
    const allowed = views[String(partner || '').toLowerCase()];
    if (!allowed) return segments || [];
    const allowedSet = new Set(allowed.map(x => String(x).toLowerCase()));
    return (segments || []).filter(s => allowedSet.has(String((s && s.source) || '').toLowerCase()));
}

async function getSegmentsWithFallback(fullId, opts = {}) {
    const segOpts = { withInfo: !!(opts && opts.withInfo) };
    if (opts && opts.partner) {
        const localOnly = await getSegments(fullId, segOpts);
        return partnerViewOnly(localOnly, opts.partner);
    }
    if (opts && opts.communityOnly) {
        const localOnly = await getSegments(fullId, segOpts);
        return communitySubmittedOnly(localOnly);
    }
    const local = await getSegments(fullId, segOpts);
    if (local && local.length > 0) return local;
    if (!fallbackOnRead()) return local || [];
    if (!parseEpisodeId(fullId)) return local || [];

    const chain = (async () => {
        const found = await fetchFallbackSegments(fullId);
        if (found && found.length > 0) {
            log.info({ fullId, count: found.length }, 'Read-path fallback hit; hydrating');
            await importFallbackSegments(fullId, found, true);
        }
        return found;
    })();
    chain.catch(() => { });

    let timer = null;
    const deadline = new Promise(resolve => {
        timer = setTimeout(() => resolve(null), FALLBACK_READ_DEADLINE_MS);
    });
    const found = await Promise.race([chain, deadline]);
    if (timer) clearTimeout(timer);
    if (!found || found.length === 0) return local || [];

    const after = await getSegments(fullId, segOpts);
    return (after && after.length > 0) ? after : (local || []);
}

async function getSkipSegment(fullId) {

    const segments = await getSegments(fullId);
    if (segments && segments.length > 0) {
        // Prefer a verified intro when one exists; unverified segments
        // still serve (by design), they just don't outrank verified
        // ones (F11 residual).
        const intro = segments.find(s => (s.label === 'Intro' || s.label === 'OP') && s.verified)
            || segments.find(s => s.label === 'Intro' || s.label === 'OP');
        if (intro) {
            return {
                start: intro.start,
                end: intro.end,
                videoId: fullId,
                source: intro.source || 'community'
            };
        }
    }

    const found = await fetchFallbackSegments(fullId);
    if (found.length > 0) {
        importFallbackSegments(fullId, found, false);
        const intro = found.find(s => s.label === 'Intro' || s.label === 'OP');
        if (intro) {
            return {
                start: intro.start,
                end: intro.end,
                label: intro.label,
                videoId: fullId,
                source: intro.source || 'community'
            };
        }
    }

    return null;
}



// Public write entry: a successful store invalidates the read cache
// for the episode and its series (Loop 2).
async function addSkipSegment(fullId, start, end, label = "Intro", userId = "anonymous", applyToSeries = false, options = {}) {
    const result = await addSkipSegmentInner(fullId, start, end, label, userId, applyToSeries, options);
    if (result) invalidateReadCache(fullId);
    return result;
}

async function addSkipSegmentInner(fullId, start, end, label = "Intro", userId = "anonymous", applyToSeries = false, options = {}) {
    await ensureInit();
    const TRUSTED_SOURCES = require('../config/upstream').TRUSTED_SOURCES;
    let isTrusted = TRUSTED_SOURCES.includes(userId);
    const origin = (options && options.origin) || 'human';

    if (validationV2()) {
        // WS3: one validation path for every door, and trust derived
        // from the server-assigned origin — never from a name a client
        // controls (an API key named after a dataset is a human submission).
        let normalized;
        try {
            normalized = validateSegmentSubmission({ fullId, start, end, label });
        } catch (err) {
            if (AUTOMATED_ORIGINS.includes(origin)) {
                log.warn({ err: err.message, fullId, start, end, label, origin }, 'Automated submission failed validation; skipped');
                return null;
            }
            throw err;
        }
        fullId = normalized.fullId;
        start = normalized.start;
        end = normalized.end;
        label = normalized.label;
        isTrusted = origin === 'importer' || origin === 'fallback';
    }

    if (typeof start !== 'number' || typeof end !== 'number' || isNaN(start) || isNaN(end) || start < 0 || end <= start) {
        log.warn({ fullId, start, end, label, userId }, "Attempted to add invalid segment, skipping");
        return null;
    }

    const cleanLabel = String(label).substring(0, 50);
    let cleanFullId = String(fullId).substring(0, 255);
    let seriesId = null;

    // Canonical parse (Loop 7): prefixed families (kitsu:/mal:/...)
    // carry two-part series keys, and a bare series ID is its own
    // seriesId — the old split(':')[0] produced seriesId 'kitsu' for
    // Kitsu writes and omitted seriesId on bare series writes (F16).
    seriesId = parseFullId(cleanFullId).seriesId || null;

    if (applyToSeries && seriesId) {
        cleanFullId = seriesId;
    }


    const existingDoc = await skipRepository.findOne({ fullId: cleanFullId });
    // WS2 tombstone: an automated writer (importer, fallback lookup,
    // chapter backfill) may not re-store a segment an admin deleted.
    // The match is overlap-based (IoU >= 0.5, or both boundaries
    // within 5s) rather than the old ±2s boundary tolerance, which a
    // jittered re-import slipped past; and for episode writes the
    // parent series doc is checked too, since a series-level deletion
    // must not be undone one episode at a time — including when the
    // episode doc does not exist yet. Human submissions are never
    // tombstone-blocked: re-submitting a deleted timing is a
    // moderation signal, not an import loop.
    if (softDeleteV2() && AUTOMATED_ORIGINS.includes(origin)) {
        const tombstoneHit = (doc) => !!(doc && doc.segments && doc.segments.some(s =>
            isDeletedSegment(s) && s.label === cleanLabel &&
            (segmentIoU(s, { start, end }) >= 0.5 ||
                (Math.abs(s.start - start) <= 5 && Math.abs(s.end - end) <= 5))
        ));
        let tombstoned = tombstoneHit(existingDoc);
        if (!tombstoned && seriesId && cleanFullId !== seriesId) {
            const seriesDoc = await skipRepository.findOne({ fullId: seriesId });
            tombstoned = tombstoneHit(seriesDoc);
        }
        if (tombstoned) {
            log.info({ fullId: cleanFullId, start, end, label: cleanLabel, origin }, 'Tombstoned segment blocked from re-storage');
            return null;
        }
    }
    if (existingDoc && existingDoc.segments && existingDoc.segments.length > 0) {
        // Soft-deleted segments do not count as duplicates: a timing an
        // admin removed can be submitted again (it lands unverified and
        // re-enters the moderation queue). Duplicates are same-label
        // segments whose overlap is at least 60% (IoU) — the old ±1s
        // boundary check let a 1.1s jitter store the same segment
        // twice, and it also blocked different labels that merely
        // shared timings, which Phase 0 keeps separate on purpose.
        const liveSegments = softDeleteV2()
            ? existingDoc.segments.filter(s => !isDeletedSegment(s))
            : existingDoc.segments;
        const isDuplicate = liveSegments.some(s =>
            s.label === cleanLabel && segmentIoU(s, { start, end }) >= 0.6
        );
        if (isDuplicate) {
            return null;
        }
    }

    // Provenance hygiene (Loop 3): identity-shaped userIds (device
    // hashes) belong in contributors, not in the source field —
    // source is a provenance class ('external', 'user', ...) and
    // per-source stats key off it. 257 stored segments carried a raw
    // device hash as their source from the old device door.
    let provenance = userId;
    if (typeof userId === 'string' && userId.startsWith('dev:')) provenance = 'device';
    else if (typeof userId === 'string' && /^[0-9a-f]{32}$/.test(userId)) provenance = 'user';

    const newSegment = {
        start, end, label: cleanLabel,
        votes: 1,
        verified: isTrusted,
        source: provenance,
        reportCount: 0,
        seriesSkip: applyToSeries === true,
        contributors: [userId],
        createdAt: new Date().toISOString()
    };

    // Duration capture (Phase 0): a submitter may report the duration
    // of the file they timed this segment on. Stored on the segment
    // when valid; an invalid value is dropped and the submission
    // proceeds without it, never rejected over this field. Gated by
    // DURATION_CAPTURE_V1; imports pass no sourceDuration and stay null.
    if (durationObs.captureEnabled()) {
        const sd = durationObs.validDuration(options && options.sourceDuration);
        if (sd !== null) newSegment.sourceDuration = sd;
    }

    // WS3: a series-wide submission is held out of serving until an
    // admin approves it in the existing moderation queue (approve
    // clears the flag). One click multiplies across a whole series, so
    // it never goes live unreviewed.
    if (validationV2() && applyToSeries) {
        newSegment.heldSeries = true;
    }

    // Moderation V2 intake: sanity holds land on every door, and
    // automated intake from a source whose nightly agreement rate is
    // poor defaults to held until consensus or votes verify it. A
    // held segment is stored (never dropped) and surfaces in the
    // exceptions queue; approve there releases it.
    if (moderationV2()) {
        const violation = consensus.sanityViolation(newSegment, null);
        if (violation) {
            newSegment.held = true;
            newSegment.heldReason = violation;
            newSegment.heldAt = new Date().toISOString();
            newSegment.heldBy = 'intake';
        } else if (AUTOMATED_ORIGINS.includes(origin)) {
            try {
                const rep = await moderationV2Svc.getSourceReputation(newSegment.source);
                if (rep && rep.total >= consensus.REPUTATION_MIN_SEGMENTS &&
                    rep.agreement !== null && rep.agreement < consensus.REPUTATION_MIN_AGREEMENT) {
                    newSegment.held = true;
                    newSegment.heldReason = 'source-reputation';
                    newSegment.heldAt = new Date().toISOString();
                    newSegment.heldBy = 'intake';
                }
            } catch { /* a reputation read failure must never block intake */ }
        }
    }

    await skipRepository.addSegment(cleanFullId, newSegment, seriesId);

    // Absence assertions (arm109): a segment stored already
    // verified (a trusted origin) supersedes any live "there is
    // no such segment" claim for the same episode and label.
    if (newSegment.verified) {
        await absenceAssertions.supersedeForSegment(cleanFullId, cleanLabel, 'segment-verified');
    }

    // A stored sourceDuration doubles as a duration observation for
    // the episode (fire-and-forget; capture only, nothing serves it).
    if (newSegment.sourceDuration != null) {
        durationObs.recordObservation(cleanFullId, newSegment.sourceDuration, 'submission');
    }

    // B-5: notify live-ticker clients (/ws/ticker) about the new segment.
    // Fire-and-forget: a broadcast failure must never fail a submission.
    try {
        const parsedId = parseFullId(cleanFullId);
        const episode = parsedId.isEpisode ? `S${parsedId.season}E${parsedId.episode}` : null;
        wsTicker.broadcast({ videoId: cleanFullId, label: cleanLabel, episode });
    } catch (e) {
        log.warn({ err: e.message }, 'wsTicker broadcast failed');
    }

    const finalSegments = await getSegments(cleanFullId);
    catalogService.registerShow(cleanFullId, finalSegments.length, finalSegments).catch(() => { });

    return newSegment;
}



async function getPendingModeration() {
    await ensureInit();
    const pending = [];
    const reported = [];
    let absences = [];

    try {
        const docs = await skipRepository.getPendingModeration();

        // Community-signal triage (arm106, consensus.triageForSegment):
        // every queue item carries a display-only score so the admin
        // queue can float evidence-carrying items to the top. The
        // reputation component reads the nightly job's stored
        // per-source agreement rates; getSourceReputation memoizes
        // the collection read, so one call per distinct source is
        // cheap. A reputation failure yields no adjustment and must
        // never break the queue (same guard as intake).
        const reputationBySource = new Map();
        const sources = new Set();
        docs.forEach(doc => {
            (doc.segments || []).forEach(seg => { if (seg) sources.add(consensus.sourceOf(seg)); });
        });
        await Promise.all([...sources].map(async (source) => {
            let entry = null;
            try {
                entry = await moderationV2Svc.getSourceReputation(source);
            } catch { /* no adjustment on failure */ }
            reputationBySource.set(source, entry);
        }));

        docs.forEach(doc => {
            if (doc.segments) {
                doc.segments.forEach((seg, index) => {
                    if (softDeleteV2() && isDeletedSegment(seg)) return;
                    const triage = consensus.triageForSegment(
                        seg, doc.segments, reputationBySource.get(consensus.sourceOf(seg)) || null);
                    if (!seg.verified) pending.push({ fullId: doc.fullId, index, ...seg, triage });
                    if (seg.reportCount > 0) reported.push({ fullId: doc.fullId, index, ...seg, triage });
                });
            }
        });

        // Score desc; ties keep newest-first, then fullId/index so
        // the order is fully deterministic. The reported list keeps
        // its storage order, as before.
        pending.sort((a, b) => {
            if (b.triage.score !== a.triage.score) return b.triage.score - a.triage.score;
            const ca = String(a.createdAt || '');
            const cb = String(b.createdAt || '');
            if (ca !== cb) return ca < cb ? 1 : -1;
            if (a.fullId !== b.fullId) return a.fullId < b.fullId ? -1 : 1;
            return a.index - b.index;
        });
    } catch (e) {
        log.error({ err: e }, 'Error fetching pending moderation');
    }

    // Absence assertions (arm109) share this queue: a failure to
    // load them must not take the segment queue down with it.
    try {
        absences = await absenceAssertions.getPendingAbsences();
    } catch (e) {
        log.error({ err: e }, 'Error fetching pending absence assertions');
    }

    return { pending, reported, absences };
}

async function resolveModerationBulk(items, action) {
    if (!items || !Array.isArray(items) || items.length === 0) return 0;
    await ensureInit();

    const grouped = {};
    for (const item of items) {
        if (!grouped[item.fullId]) grouped[item.fullId] = [];
        grouped[item.fullId].push(item.index);
    }

    let modifiedCount = 0;
    for (const fullId in grouped) {
        const indices = grouped[fullId].sort((a, b) => b - a);
        const doc = await skipRepository.findByFullId(fullId);
        if (!doc || !doc.segments) continue;

        let changed = false;
        const approvedLabels = [];
        indices.forEach(idx => {
            if (action === 'delete') {
                if (softDeleteV2()) {
                    // WS2: soft delete — mark, never splice, so the
                    // segment stays as a tombstone and array indices
                    // (the queue's addressing) remain stable.
                    if (doc.segments[idx] && !doc.segments[idx].deletedAt) {
                        doc.segments[idx].deletedAt = new Date().toISOString();
                        doc.segments[idx].deletedBy = 'admin';
                        changed = true;
                    }
                } else {
                    doc.segments.splice(idx, 1);
                    changed = true;
                }
            } else if (action === 'approve') {
                if (doc.segments[idx]) {
                    doc.segments[idx].verified = true;
                    approvedLabels.push(doc.segments[idx].label);
                    doc.segments[idx].reportCount = 0;
                    // WS3: approving a held series-wide segment releases it.
                    if (validationV2()) delete doc.segments[idx].heldSeries;
                    // Moderation V2: approving a held segment in the
                    // exceptions queue releases the hold.
                    if (moderationV2()) {
                        delete doc.segments[idx].held;
                        delete doc.segments[idx].heldReason;
                        delete doc.segments[idx].heldAt;
                        delete doc.segments[idx].heldBy;
                    }
                    changed = true;
                }
            }
        });

        if (changed) {
            await skipRepository.updateSegments(fullId, doc.segments);
            modifiedCount += indices.length;
            if (softDeleteV2()) await refreshCatalogEpisode(fullId);
            // Absence assertions (arm109): approving a segment
            // supersedes any live "there is no such segment"
            // claim for the same episode and label.
            for (const label of approvedLabels) {
                await absenceAssertions.supersedeForSegment(fullId, label, 'segment-approved');
            }
        }
    }
    return modifiedCount;
}

async function resolveModeration(fullId, index, action) {
    return await resolveModerationBulk([{ fullId, index }], action) > 0;
}

async function reportSegment(fullId, index, reporterId) {
    await ensureInit();
    const doc = await skipRepository.findByFullId(fullId);
    if (!doc || !doc.segments[index]) return false;
    const seg = doc.segments[index];
    // Reporter dedupe (audit F2): reports are recorded per
    // authenticated identity; reportCount is the count of unique
    // reporters plus any pre-dedupe legacy count (reportsBase).
    if (!Array.isArray(seg.reports)) {
        seg.reportsBase = seg.reportCount || 0;
        seg.reports = [];
    }
    let isNewReport = false;
    if (reporterId) {
        if (!seg.reports.some(r => r.by === reporterId)) {
            seg.reports.push({ by: reporterId, at: new Date().toISOString() });
            isNewReport = true;
        }
    } else {
        seg.reportsBase = (seg.reportsBase || 0) + 1;
        isNewReport = true;
    }
    seg.reportCount = (seg.reportsBase || 0) + seg.reports.length;
    await skipRepository.updateSegments(fullId, doc.segments);
    // Auto-moderation evaluates thresholds on each new report
    // (fire-and-forget; never blocks or fails the report itself).
    if (isNewReport && process.env.NODE_ENV !== 'test') {
        setImmediate(() => {
            require('./automod').evaluateSegment(fullId, index).catch(() => {});
        });
    }
    return true;
}

// Public review queue (Loop 12 F05): community segments awaiting
// confirmation. Thin wrapper over the repository aggregation.
async function getReviewQueue(limit = 50) {
    await ensureInit();
    try {
        return await skipRepository.getReviewQueue(limit);
    } catch (e) {
        log.error({ err: e.message }, 'getReviewQueue error');
        return [];
    }
}

async function getSegmentsForShow(imdbId, options) {
    await ensureInit();
    try {
        return await skipRepository.getSegmentsForShow(imdbId, options);
    } catch (e) {
        log.error({ err: e.message }, 'getSegmentsForShow error');
        return [];
    }
}

async function getSegmentsForShowWithTimes(imdbId) {
    await ensureInit();
    try {
        return await skipRepository.getSegmentsForShowWithTimes(imdbId);
    } catch (e) {
        log.error({ err: e.message }, 'getSegmentsForShowWithTimes error');
        return [];
    }
}


async function getShowSegmentRows(imdbId) {
    await ensureInit();
    try {
        return await skipRepository.getShowSegmentRows(imdbId);
    } catch (e) {
        log.error({ err: e.message }, 'getShowSegmentRows error');
        return [];
    }
}

async function getSeasonStoreEpisodes(imdbId, season) {
    await ensureInit();
    try {
        return await skipRepository.getSeasonStoreEpisodes(imdbId, season);
    } catch (e) {
        log.error({ err: e.message }, 'getSeasonStoreEpisodes error');
        return [];
    }
}

// Batched season read for the season route: what getSegments
// would return for every candidate episode of one season,
// computed from a constant number of reads instead of one
// fan-out per episode (over a thousand sequential round trips
// for the longest seasons, which is where that route's cold
// cost lived). The per-episode computation is
// getSegmentsUncached's own, step for step: the read cache
// first; then the catalog bake for the episode when it holds
// segments, and nothing else (series skips never join the bake
// path); otherwise the episode's stored doc plus the series
// doc's series-wide skips; and the same serve/merge tail, so
// the verified pick, the unverified fallback and the
// visibility gate all behave exactly as the per-episode read
// behaves. The bake comes from the season slice the route
// already fetched (slicedShow): the slice carries the same
// episode entries the full doc getSegments reads, only the
// other seasons never cross the wire. The season's stored
// docs arrive in one range read (skipRepository
// .getEpisodeDocs, which also fills the findByFullId cache
// the fan-out would have filled), and every computed episode
// lands in the read cache, so warm per-episode reads after a
// batched season read hit the same entries the fan-out would
// have left behind. The store read asks only for the episodes
// the bake does not cover, the exact set the fan-out would
// have read: on the largest season the bake covers two of
// every three episodes, and reading the covered docs anyway
// moved megabytes for nothing.
//
// Returns a Map of episode number -> served segments, or
// null when the batch cannot vouch for the season: a read
// failed, a stored shape was not the array the per-episode
// read expects (its own read would throw and serve nothing
// for the episode; the fallback reproduces that faithfully),
// or the batch found no raw segment anywhere (a silent miss
// must never serve less than the fan-out would). The route
// falls back to the per-episode fan-out on null.
async function getSeasonSegmentsBatched(imdbId, season, episodeNumbers, slicedShow) {
    await ensureInit();
    try {
        const results = new Map();
        const misses = [];
        for (const ep of episodeNumbers || []) {
            const cached = readCacheGet(`${imdbId}:${season}:${ep}`);
            if (cached !== undefined) results.set(ep, cached);
            else misses.push(ep);
        }
        if (!misses.length) return results;

        // A failed slice fetch throws into the catch below and
        // returns null (the fan-out then reproduces whatever
        // the per-episode catalog read does); a null result is
        // a show with no catalog doc, where the per-episode
        // read takes the store path for every episode, exactly
        // as the batch does with show = null.
        const show = slicedShow !== undefined
            ? slicedShow
            : await catalogService.getShowSeasonByImdbId(imdbId, season);

        const bakeOf = (ep) => {
            const entry = show && show.episodes ? show.episodes[`${season}:${ep}`] : null;
            return entry ? entry.segments : null;
        };
        const storeNeeded = misses.filter(ep => {
            const bake = bakeOf(ep);
            return !(Array.isArray(bake) && bake.length > 0);
        });
        const [docs, seriesDoc] = await Promise.all([
            storeNeeded.length
                ? skipRepository.getEpisodeDocs(storeNeeded.map(ep => `${imdbId}:${season}:${ep}`))
                : Promise.resolve([]),
            storeNeeded.length
                ? skipRepository.findByFullId(imdbId)
                : Promise.resolve(null)
        ]);
        const byFullId = new Map();
        for (const doc of docs || []) {
            if (doc && doc.fullId) byFullId.set(doc.fullId, doc);
        }
        if (seriesDoc && seriesDoc.segments != null && !Array.isArray(seriesDoc.segments)) {
            return null;
        }
        const seriesSkips = (seriesDoc && Array.isArray(seriesDoc.segments))
            ? seriesDoc.segments.filter(s => s.seriesSkip)
            : [];

        let sawRaw = seriesSkips.length > 0;
        for (const ep of misses) {
            const videoId = `${imdbId}:${season}:${ep}`;
            const bake = bakeOf(ep);
            let raw;
            if (Array.isArray(bake) && bake.length > 0) {
                sawRaw = true;
                raw = bake.map(s => ({ ...s, videoId }));
            } else {
                if (bake != null && !Array.isArray(bake)) return null;
                const doc = byFullId.get(videoId);
                if (doc && doc.segments != null && !Array.isArray(doc.segments)) return null;
                raw = doc && Array.isArray(doc.segments)
                    ? doc.segments.map(s => ({ ...s, videoId }))
                    : [];
                if (raw.length) sawRaw = true;
                if (seriesSkips.length) {
                    raw = [...raw, ...seriesSkips.map(s => ({ ...s, videoId }))];
                }
            }
            const served = mergeSegments(serveSegments(raw));
            readCacheSet(videoId, served);
            results.set(ep, served);
        }
        if (!sawRaw) return null;
        return results;
    } catch (e) {
        log.error({ err: e.message, imdbId, season }, 'getSeasonSegmentsBatched error');
        return null;
    }
}

// ---------------------------------------------------------------------------
// Per-show segment summaries
// ---------------------------------------------------------------------------
// The episodes route folds every visible segment row of a show
// into per-episode label statuses plus the serving timing per
// label (the fold itself lives in utils/segment-summary). Computed
// from the live store that fold costs one aggregation over the
// show's docs: seconds on this database for a long series, paid
// cold by the first reader after every restart. The summary bakes
// that fold ahead of time, the way episode segments are already
// baked into the catalog: a full build from the same rows the
// route would read, then a per-episode refresh on every segment
// write (the repository write hook below), so the summary tracks
// adds, votes, moderation and purges exactly like the bake does.
// Routes read the summary on cold and warm paths alike and fall
// back to the live rows only for shows with no completed summary,
// kicking off a background build so the next read is baked.

// Full build for one show from the live rows, marked complete.
// Only complete summaries are served; a failed build leaves
// whatever was there before untouched.
async function buildShowSegmentSummary(imdbId) {
    await ensureInit();
    try {
        const rows = await skipRepository.getShowSegmentRows(imdbId);
        const { byEpisode, servingByEpisode } = foldShowSegmentRows(rows);
        // The fold -> stored-shape conversion (segment-summary's
        // summaryEpisodesFromFold) keys episodes from the raw
        // fullId parts (season 0 stays "0", where parseFullId
        // would say null) and, since arm116, refuses implausible
        // episode keys, so a nonsense season can never be baked
        // into a summary.
        const episodes = summaryEpisodesFromFold(imdbId, byEpisode, servingByEpisode);
        let hasSeriesSkip = false;
        try {
            hasSeriesSkip = docHasSeriesSkip(await skipRepository.findByFullId(imdbId));
        } catch { /* the flag only guards one enumeration fallback */ }
        const summary = {
            version: 1,
            complete: true,
            builtAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            hasSeriesSkip,
            episodes
        };
        await segmentSummaryRepository.upsertSummary(imdbId, summary);
        return summary;
    } catch (e) {
        log.error({ err: e.message, imdbId }, 'buildShowSegmentSummary error');
        return null;
    }
}

// The show's baked summary, or null when none has completed a
// full build yet (routes then read the live rows and trigger a
// build, the catalog bake's self-heal pattern).
async function getShowSegmentSummary(imdbId) {
    await ensureInit();
    try {
        const doc = await segmentSummaryRepository.findByImdbId(imdbId);
        return doc && doc.complete ? doc : null;
    } catch (e) {
        log.error({ err: e.message, imdbId }, 'getShowSegmentSummary error');
        return null;
    }
}

// Per-episode refresh after a segment write: refold just the
// written episode from its stored doc and set just its entry.
// A write to the bare show doc refreshes the series-skip flag
// instead. No-ops for non-IMDb families (summaries only serve
// the IMDb-keyed routes) and for shows with no completed summary
// (the repository writes only touch existing docs; the first
// route read builds the summary whole).
async function refreshShowSegmentSummary(fullId) {
    await ensureInit();
    try {
        const parsed = parseFullId(fullId);
        const seriesId = parsed.seriesId;
        if (!seriesId || !/^tt\d+$/.test(seriesId)) return;
        // Raw parts, not parsed.season: season 0 must key as "0".
        const parts = String(fullId).split(':');
        if (parts.length >= 3 && parts[0] === seriesId) {
            const epKey = `${parts[1]}:${parts[2]}`;
            // arm116: a write under an implausible episode key
            // evicts that key from the summary instead of
            // refreshing it in; the gate keeps nonsense
            // numbering out of the baked surfaces.
            if (!parseEpisodeKey(epKey)) {
                await segmentSummaryRepository.unsetEpisode(seriesId, epKey);
                return;
            }
            const doc = await skipRepository.findByFullId(fullId);
            const entry = summarizeEpisodeSegments(doc && doc.segments);
            await segmentSummaryRepository.setEpisode(seriesId, epKey, entry);
        } else if (String(fullId) === seriesId) {
            const doc = await skipRepository.findByFullId(fullId);
            await segmentSummaryRepository.setSeriesSkip(seriesId, docHasSeriesSkip(doc));
        }
    } catch (e) {
        log.warn({ err: e.message, fullId }, 'Segment summary refresh failed');
    }
}

// Every repository write (submission, vote, moderation resolve,
// automod, duplicate cleanup) notifies here, so the summary is
// refreshed at the same moments and in the same fire-and-forget
// spirit as the catalog bake. Registered at module load; the
// repository cannot require this service without a cycle.
skipRepository.onSegmentsWritten = (fullId) => {
    refreshShowSegmentSummary(fullId).catch(() => { });
};

// Catalog coverage for one show (player v2 search, SPEC section 6
// addition 1): how much of the show we track and how much of that
// carries skip timings. Since arm116 this is a thin shape adapter
// over the ONE shared derivation (utils/coverage.computeCoverage),
// the same computation the show page header, the episodes payload,
// and the catalog bake all read, so the surfaces cannot disagree
// again (audit round 2, D2). The inputs are the two baked stores:
// the catalog doc's episode map and the segment summary. A show
// with no completed summary yet gets the same derivation over a
// live fold of its rows, shaped like a summary, so the answer does
// not depend on which source fed it. `episodesWithSkips` is the
// derivation's episodesWithTimings: episodes carrying at least one
// serving timing, the quantity the show page labels "episodes
// with timings".
// The input assembly behind both coverage adapters: the two
// baked stores (catalog episode map + segment summary), with the
// live fold standing in for a summary the show does not have yet.
// The derivation itself is the ONE shared computation
// (utils/coverage.computeCoverage); the adapters below only map
// its fields, so no surface can drift from the others.
async function computeShowCoverage(imdbId) {
    await ensureInit();
    const [meta, summary] = await Promise.all([
        catalogService.getShowMetaByImdbId(imdbId).catch(() => null),
        getShowSegmentSummary(imdbId)
    ]);
    let summaryLike = summary;
    if (!summaryLike) {
        const rows = await skipRepository.getShowSegmentRows(imdbId);
        const { byEpisode, servingByEpisode } = foldShowSegmentRows(rows);
        let hasSeriesSkip = false;
        try {
            hasSeriesSkip = docHasSeriesSkip(await skipRepository.findByFullId(imdbId));
        } catch { /* the flag only guards the movie fallback below */ }
        summaryLike = {
            episodes: summaryEpisodesFromFold(imdbId, byEpisode, servingByEpisode),
            hasSeriesSkip
        };
    }
    return {
        coverage: computeCoverage(meta ? meta.episodes : null, summaryLike),
        found: !!(meta || summary)
    };
}

async function getShowCoverage(imdbId) {
    try {
        const { coverage } = await computeShowCoverage(imdbId);
        return {
            episodesWithSkips: coverage.episodesWithTimings,
            episodesTracked: coverage.episodesTracked,
            seasonsCovered: coverage.seasonsCovered
        };
    } catch (e) {
        log.error({ err: e.message, imdbId }, 'getShowCoverage error');
        return { episodesWithSkips: 0, episodesTracked: 0, seasonsCovered: 0 };
    }
}

// The full derivation for the catalog quick-look (arm117): all
// four figures, named as the episodes payload names them, from
// the same assembly and the same computation as getShowCoverage.
// Answers null when neither baked store knows the show, so the
// route can 404 the way the episodes route does; a failure reads
// as all zeros rather than failing the caller, matching
// getShowCoverage.
async function getShowCoverageFull(imdbId) {
    try {
        const { coverage, found } = await computeShowCoverage(imdbId);
        if (!found) return null;
        return {
            episodesTracked: coverage.episodesTracked,
            episodesWithTimings: coverage.episodesWithTimings,
            seasonsCovered: coverage.seasonsCovered,
            totalSegments: coverage.totalSegments
        };
    } catch (e) {
        log.error({ err: e.message, imdbId }, 'getShowCoverageFull error');
        return { episodesTracked: 0, episodesWithTimings: 0, seasonsCovered: 0, totalSegments: 0 };
    }
}

// Batch form of getShowCoverageFull for the catalog listing
// (arm125, design audit roadmap item 3): the catalog's grid cards
// and table rows carry a coverage bar, and the bar's numbers must
// be the shared derivation's, not a second counting that can
// drift from the show page's. Runs the same per-show assembly
// (computeShowCoverage) for each ID and answers a map; a show
// neither baked store knows maps to null, and a per-show failure
// maps to null rather than failing the batch, matching the
// single-show version's read-as-zeros discipline one level up.
async function getCoverageForShows(imdbIds) {
    const out = {};
    const ids = [...new Set((imdbIds || []).filter((id) => typeof id === 'string' && id))];
    await Promise.all(ids.map(async (imdbId) => {
        try {
            const { coverage, found } = await computeShowCoverage(imdbId);
            out[imdbId] = found ? {
                episodesTracked: coverage.episodesTracked,
                episodesWithTimings: coverage.episodesWithTimings,
                seasonsCovered: coverage.seasonsCovered,
                totalSegments: coverage.totalSegments
            } : null;
        } catch (e) {
            log.error({ err: e.message, imdbId }, 'getCoverageForShows error');
            out[imdbId] = null;
        }
    }));
    return out;
}

// Visible segment count for one episode doc, for the rare
// episode the segment store knows but the catalog bake has not
// registered yet: the episodes route lists those episodes from
// the summary union (arm116) and needs their segment count from
// the only place it exists, the doc itself.
async function countVisibleSegmentsForEpisode(fullId) {
    await ensureInit();
    try {
        const doc = await skipRepository.findByFullId(fullId);
        return visibleSegments((doc && doc.segments) || []).length;
    } catch (e) {
        log.error({ err: e.message, fullId }, 'countVisibleSegmentsForEpisode error');
        return 0;
    }
}

async function getReviewGroups(limit = 30) {
    await ensureInit();
    try {
        return await skipRepository.getReviewGroups(limit);
    } catch (e) {
        log.error({ err: e.message }, 'getReviewGroups error');
        return [];
    }
}

// The verified segment currently serving for one slot, if any. Used by
// the review UI as the reference lane on the timeline.
async function getCurrentSegment(fullId, label) {
    await ensureInit();
    try {
        const doc = await skipRepository.findByFullId(fullId);
        const verified = ((doc && doc.segments) || [])
            .filter(s => (s.label || 'Intro') === label && s.verified === true && !s.deletedAt)
            .sort((a, b) => (b.votes || 0) - (a.votes || 0));
        return verified.length ? { start: verified[0].start, end: verified[0].end } : null;
    } catch (e) {
        log.error({ err: e.message }, 'getCurrentSegment error');
        return null;
    }
}

// One voter's ballot on one segment. Votes are stored per voter
// (seg.voters) so a voter can change their mind but never stack;
// seg.votes is the recomputed total: any pre-ballot legacy count
// (votesBase) plus the sum of current ballots. Pure function, unit
// tested; voteSegment below handles persistence.
function applyVote(seg, voterKey, value) {
    if (!Array.isArray(seg.voters)) {
        seg.votesBase = seg.votes || 0;
        seg.voters = [];
    }
    const existing = seg.voters.findIndex(v => v.by === voterKey);
    if (existing >= 0) seg.voters[existing].value = value;
    else seg.voters.push({ by: voterKey, value, at: new Date().toISOString() });
    seg.votes = (seg.votesBase || 0) + seg.voters.reduce((sum, v) => sum + (v.value || 0), 0);
    return seg.votes;
}

async function voteSegment(fullId, match, voterKey, value) {
    await ensureInit();
    const doc = await skipRepository.findByFullId(fullId);
    if (!doc || !Array.isArray(doc.segments)) return null;
    const idx = doc.segments.findIndex(s =>
        s.label === match.label
        && Math.abs((s.start || 0) - match.start) <= 1
        && Math.abs((s.end || 0) - match.end) <= 1
        && !s.deletedAt);
    if (idx < 0) return null;
    const seg = doc.segments[idx];
    const votes = applyVote(seg, voterKey, value);
    await skipRepository.updateSegments(fullId, doc.segments);
    invalidateReadCache(fullId);
    return { votes, verified: !!seg.verified };
}

async function cleanupDuplicates() {
    await ensureInit();
    log.info('Starting duplicate cleanup...');

    let totalRemoved = 0;
    try {
        const docs = await skipRepository.find({ "segments.1": { $exists: true } });

        for (const doc of docs) {
            const originalCount = doc.segments.length;
            const uniqueSegments = [];

            for (const seg of doc.segments) {
                const isDuplicate = uniqueSegments.some(existing =>
                    Math.abs(existing.start - seg.start) < 1.0 &&
                    Math.abs(existing.end - seg.end) < 1.0
                );

                if (!isDuplicate) {
                    uniqueSegments.push(seg);
                }
            }

            if (uniqueSegments.length < originalCount) {
                const removedCount = originalCount - uniqueSegments.length;
                log.info(`Removing ${removedCount} duplicates from ${doc.fullId}`);
                await skipRepository.updateSegments(doc.fullId, uniqueSegments);
                totalRemoved += removedCount;
            }
        }
    } catch (e) {
        log.error(`Duplicate cleanup failed: ${e.message}`);
    }

    return totalRemoved;
}

module.exports = {
    getSkipSegment,
    getSegments,
    getSegmentsWithFallback,
    fetchFallbackSegments,
    fetchMediaLookup,
    fetchMediaLookupDetailed,
    getAllSegments,
    getRecentSegments,
    getReviewQueue,
    getSegmentsForShow,
    getSegmentsForShowWithTimes,
    getShowSegmentRows,
    getSeasonStoreEpisodes,
    getSeasonSegmentsBatched,
    getShowSegmentSummary,
    buildShowSegmentSummary,
    refreshShowSegmentSummary,
    getShowCoverage,
    getShowCoverageFull,
    getCoverageForShows,
    countVisibleSegmentsForEpisode,
    getReviewGroups,
    getCurrentSegment,
    voteSegment,
    applyVote,
    getSegmentCount,
    getContributorBreakdown,
    addSkipSegment,
    validateSegmentSubmission,
    SegmentValidationError,
    cleanupDuplicates,
    getPendingModeration,
    resolveModeration,
    resolveModerationBulk,
    reportSegment,
    // Moderation V2: used by the conflict resolver and the nightly
    // job to re-bake an episode after a moderation state change.
    refreshCatalogEpisode,
    serveSegments,
    visibleSegments,
    // arm143: exported for the MAL mapping guard tests.
    findMalMatch,
    malMatchYearConsistent,
    mergeSegments,
    attachServeInfoFromDocs
};
