const skipRepository = require('../repositories/skip.repository');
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
    const parsed = parseEpisodeId(id);
    const seriesId = parsed ? parsed.seriesId : id;
    readCache.delete(seriesId);
    for (const key of [...readCache.keys()]) {
        if (key.startsWith(seriesId + ':')) readCache.delete(key);
    }
}

async function getSegments(fullId) {
    const cleanId = String(fullId).trim();
    const cached = readCacheGet(cleanId);
    if (cached !== undefined) return cached;
    const segments = await getSegmentsUncached(cleanId);
    readCacheSet(cleanId, segments);
    return segments;
}

async function getSegmentsUncached(fullId) {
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
        const name = metaRes.data?.meta?.name;
        if (!name) {
            // Definitive "no such show": cache the miss so the mapping
            // is not re-attempted on every chain. A failed request
            // (below) is NOT cached — an outage must not poison it.
            await cacheRepository.setCache(`mal:${cleanId}`, null, NEGATIVE_CACHE_TTL_MS);
            return null;
        }

        log.debug({ name }, 'Searching MAL ID');
        const jikanRes = await axios.get(`https://api.jikan.moe/v4/anime?q=${encodeURIComponent(name)}&type=tv&limit=1`, { timeout: 5000 });

        if (jikanRes.data?.data?.[0]?.mal_id) {
            const malId = jikanRes.data.data[0].mal_id;
            log.debug({ imdbId, name, malId }, 'Mapped to MAL ID');
            await cacheRepository.setCache(`mal:${imdbId}`, malId);
            return malId;
        }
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
            const jikanRes = await axios.get(`https://api.jikan.moe/v4/anime?q=${encodeURIComponent(name)}&type=tv&limit=1`, { timeout: 5000 });
            if (jikanRes.data?.data?.[0]?.mal_id) {
                const malId = jikanRes.data.data[0].mal_id;
                await cacheRepository.setCache(`mal:${kitsuId}`, malId);
                return malId;
            }
        }
    } catch (e) {
        log.error({ kitsuId, err: e.message }, 'Kitsu mapping failed');
    }

    await cacheRepository.setCache(`mal:${kitsuId}`, null, NEGATIVE_CACHE_TTL_MS);
    return null;
}

async function fetchMalTimes(malId, episode) {
    const cacheKey = `mal-times:${malId}:${episode}`;
    const entry = await cacheRepository.getCacheEntry(cacheKey);
    if (entry) return entry.value;

    try {
        const url = `https://upstream.invalid/v2/skip-times/${malId}/${episode}?types[]=op&types[]=ed&episodeLength=0`;
        const res = await axios.get(url, { timeout: 6000 });
        if (res.data.found && res.data.results) {
            const op = res.data.results.find(r => r.skipType === 'op');
            if (op && op.interval) {
                const result = {
                    start: op.interval.startTime,
                    end: op.interval.endTime,
                    label: 'Intro',
                    source: 'external-source-d'
                };
                await cacheRepository.setCache(cacheKey, result);
                return result;
            }
        }
    } catch (e) {
        // ExternalSourceD answered 404 = confirmed absence; anything else is
        // transient and must not be cached as a permanent miss (F15).
        if (e.response?.status === 404) {
            await cacheRepository.setCache(cacheKey, null, NEGATIVE_CACHE_TTL_MS);
        }
        return null;
    }

    // ExternalSourceD answered: found === false, or no OP in the results.
    await cacheRepository.setCache(cacheKey, null, NEGATIVE_CACHE_TTL_MS);
    return null;
}



async function fetchAnimeTimes(malId, episode, imdbId) {
    // B-3: ExternalSourceE requires a client ID from env; degrade gracefully.
    if (!ANIME_TS.CLIENT_ID) return null;
    const cacheKey = `as:${malId || imdbId}:${episode}`;
    const entry = await cacheRepository.getCacheEntry(cacheKey);
    if (entry) return entry.value;

    let upstreamAnswered = false;
    try {
        let showId = null;
        let name = null;
        if (imdbId) {
            try {
                const metaRes = await axios.get(`https://v3-cinemeta.strem.io/meta/series/${imdbId}.json`, { timeout: 5000 });
                name = metaRes.data?.meta?.name;
            } catch { }
        }

        if (name) {
            const searchRes = await axios.post(ANIME_TS.BASE_URL, {
                query: `query ($search: String!) { searchShows(search: $search) { id name } }`,
                variables: { search: name }
            }, { headers: { 'X-Client-ID': ANIME_TS.CLIENT_ID }, timeout: 6000 });

            const shows = searchRes.data?.data?.searchShows;
            if (shows && shows.length > 0) {
                const match = shows.find(s => s.name.toLowerCase() === name.toLowerCase()) || shows[0];
                showId = match.id;
            }
        }

        if (!showId) {
            // Cache the miss only when the name resolved and ExternalSourceE
            // actually answered the search. A null name means the
            // Cinemeta lookup failed — transient, never cached (F15).
            if (name) {
                await cacheRepository.setCache(cacheKey, null, NEGATIVE_CACHE_TTL_MS);
            }
            return null;
        }

        const query = `
            query ($showId: ID!, $episodeNumber: Float!) {
                findEpisodesByShowId(showId: $showId) {
                    number
                    timestamps {
                        at
                        type {
                            name
                        }
                    }
                }
            }
        `;

        const res = await axios.post(ANIME_TS.BASE_URL, {
            query,
            variables: { showId, episodeNumber: parseFloat(episode) }
        }, {
            headers: { 'X-Client-ID': ANIME_TS.CLIENT_ID },
            timeout: 6000
        });

        upstreamAnswered = true;
        const episodes = res.data?.data?.findEpisodesByShowId || [];
        const episodeData = episodes.find(e => e.number === parseFloat(episode));

        if (episodeData && episodeData.timestamps) {
            const timestamps = episodeData.timestamps;
            const introStart = timestamps.find(t => t.type.name.toLowerCase().includes('opening') || t.type.name.toLowerCase().includes('intro'));

            if (introStart) {
                const currentIndex = timestamps.indexOf(introStart);
                const next = timestamps[currentIndex + 1];

                const result = {
                    start: introStart.at,
                    end: next ? next.at : introStart.at + 90,
                    label: 'Intro',
                    source: 'external-source-e'
                };

                await cacheRepository.setCache(cacheKey, result);
                return result;
            }
        }
    } catch (e) {
        log.error({ err: e.message }, 'ExternalSourceE fetch failed');
    }

    // Cache the miss only when ExternalSourceE actually answered (F15).
    if (upstreamAnswered) {
        await cacheRepository.setCache(cacheKey, null, NEGATIVE_CACHE_TTL_MS);
    }
    return null;
}

const MEDIA_LOOKUP_LABELS = {
    intro: 'Intro',
    recap: 'Recap',
    credits: 'Credits',
    preview: 'Preview',
    outro: 'Outro'
};

function msToSec(ms) {
    if (ms == null || ms === undefined) return null;
    return Math.round(ms / 1000);
}

function parseMediaLookupEntry(entry, label) {
    const startMs = entry.start_ms ?? entry.startMs;
    const endMs = entry.end_ms ?? entry.endMs;
    const startSec = entry.start_sec ?? entry.startSec;
    const endSec = entry.end_sec ?? entry.endSec;

    let start = startMs != null ? msToSec(startMs) : (typeof startSec === 'number' ? startSec : 0);
    let end = endMs != null ? msToSec(endMs) : (typeof endSec === 'number' ? endSec : null);

    if (start == null) start = 0;
    if (end == null || end <= start) return null;

    return { start, end, label, source: 'external-source' };
}

// Detailed MediaLookup v4 lookup. Returns
// { segments, skippedNullEnd, mismatch } so bulk callers (the indexer)
// can keep honest stats. fetchMediaLookup() below is the segments-only
// wrapper the on-demand path has always used.
//
// MediaLookup v4 keys episode order by TVDB, which can differ from the
// IMDb season/episode numbers IntroHater keys by. When the response
// names a different season or episode than the one requested, the
// segments are dropped (never saved under the wrong key) and the
// mismatch is reported to the caller.
async function fetchMediaLookupDetailed(imdbId, season, episode) {
    const cacheKey = `media-lookup:${imdbId}:${season}:${episode}`;
    const entry = await cacheRepository.getCacheEntry(cacheKey);
    if (entry) {
        // A stored null is a cached miss: honor it instead of
        // re-fetching on every lookup (negative caching).
        return { segments: entry.value != null ? entry.value : null, skippedNullEnd: 0, mismatch: false };
    }

    const miss = { segments: null, skippedNullEnd: 0, mismatch: false };
    if (!MEDIA_LOOKUP.BASE_URL) return miss;

    try {
        const url = `${MEDIA_LOOKUP.BASE_URL}/media?imdb_id=${encodeURIComponent(imdbId)}&season=${season}&episode=${episode}`;
        log.debug({ url }, 'Fetching from MediaLookup');
        const config = { timeout: 8000 };
        if (MEDIA_LOOKUP.API_KEY) config.headers = { Authorization: `Bearer ${MEDIA_LOOKUP.API_KEY}` };
        const res = await axios.get(url, config);
        const data = res.data;
        if (!data) {
            await cacheRepository.setCache(cacheKey, null, NEGATIVE_CACHE_TTL_MS);
            return miss;
        }

        // TVDB-canonical ordering check. Only enforced when the API
        // actually returns season/episode numbers to compare against.
        const returnedSeason = data.season != null ? parseInt(data.season, 10) : null;
        const returnedEpisode = data.episode != null ? parseInt(data.episode, 10) : null;
        if ((returnedSeason != null && returnedSeason !== parseInt(season, 10)) ||
            (returnedEpisode != null && returnedEpisode !== parseInt(episode, 10))) {
            log.warn({ imdbId, season, episode, returnedSeason, returnedEpisode }, 'MediaLookup season/episode mismatch, dropping segments');
            await cacheRepository.setCache(cacheKey, null, NEGATIVE_CACHE_TTL_MS);
            return { segments: null, skippedNullEnd: 0, mismatch: true };
        }

        const segments = [];
        let skippedNullEnd = 0;

        for (const [type, label] of Object.entries(MEDIA_LOOKUP_LABELS)) {
            const entries = data[type];
            if (!Array.isArray(entries)) continue;
            for (const entry of entries) {
                // end_ms null means "through the end of the file". Our
                // segment model needs a real end time, so these are
                // skipped and counted, never given an invented end.
                const rawEnd = entry.end_ms ?? entry.endMs ?? entry.end_sec ?? entry.endSec;
                if (rawEnd == null) skippedNullEnd++;
                const parsed = parseMediaLookupEntry(entry, label);
                if (parsed) segments.push(parsed);
            }
        }

        if (segments.length > 0) {
            log.info({ imdbId, season, episode, count: segments.length, skippedNullEnd }, 'MediaLookup hit');
            await cacheRepository.setCache(cacheKey, segments);
            return { segments, skippedNullEnd, mismatch: false };
        }

        if (skippedNullEnd > 0) {
            // A hit we cannot store. Report it instead of caching it as
            // a plain miss so the counts stay honest.
            await cacheRepository.setCache(cacheKey, null, NEGATIVE_CACHE_TTL_MS);
            return { segments: null, skippedNullEnd, mismatch: false };
        }
    } catch (e) {
        if (e.response?.status !== 404) {
            // Transient failure: return the miss WITHOUT caching it,
            // so a ExternalSource outage does not permanently blind this
            // episode's fallback lookups (F15).
            log.error({ imdbId, season, episode, err: e.message }, 'MediaLookup fetch failed');
            return miss;
        }
    }

    // Confirmed absence: a 404, or a 200 with no usable segments.
    await cacheRepository.setCache(cacheKey, null, NEGATIVE_CACHE_TTL_MS);
    return miss;
}

async function fetchMediaLookup(imdbId, season, episode) {
    const { segments } = await fetchMediaLookupDetailed(imdbId, season, episode);
    return segments;
}

async function fetchIntroLookup(imdbId, season, episode) {
    const cacheKey = `intro-lookup:${imdbId}:${season}:${episode}`;
    const entry = await cacheRepository.getCacheEntry(cacheKey);
    if (entry) return entry.value;

    if (!INTRO_LOOKUP.BASE_URL) return null;

    try {
        const url = `${INTRO_LOOKUP.BASE_URL}/intro?imdb_id=${imdbId}&season=${season}&episode=${episode}`;
        log.debug({ url }, 'Fetching from IntroLookup');
        const res = await axios.get(url, { timeout: 6000 });


        if (res.data && res.data.start_sec != null && res.data.end_sec != null) {
            const segments = [{
                start: res.data.start_sec,
                end: res.data.end_sec,
                label: 'Intro',
                source: 'external-source-b'
            }];

            log.info({ imdbId, season, episode, start: segments[0].start, end: segments[0].end }, 'IntroLookup hit');
            await cacheRepository.setCache(cacheKey, segments);
            return segments;
        }
    } catch (e) {

        if (e.response?.status !== 404) {
            // Transient failure (timeout, 5xx, rate limit): return the
            // miss WITHOUT caching it. A permanent null here blinds
            // every future lookup for the episode (F15).
            log.error({ imdbId, season, episode, err: e.message }, 'IntroLookup fetch failed');
            return null;
        }
    }

    // Confirmed absence: a 404, or a 200 with no intro data.
    await cacheRepository.setCache(cacheKey, null, NEGATIVE_CACHE_TTL_MS);
    return null;
}



// Parse an episode-level ID into its fallback lookup parts. Series and
// bare-movie IDs return null: the fallback chain is per-episode, and
// series/movie polling must never trigger it.
function parseEpisodeId(fullId) {
    const parsed = parseFullId(fullId);
    if (!parsed || !parsed.isEpisode) return null;
    return { imdbId: parsed.seriesId, season: parsed.season, episode: parsed.episode };
}

// The full fallback chain for one episode: IntroLookup and MediaLookup
// (IMDb-keyed titles), then ExternalSourceD / ExternalSourceE via the MAL mapping.
// Returns every segment found across all sources (each fetcher caches
// its own result, including misses), in source-priority order. An empty
// array means no source had anything.
async function fetchFallbackSegments(fullId) {
    const parsed = parseEpisodeId(fullId);
    if (!parsed) return [];
    const { imdbId, season, episode } = parsed;
    const collected = [];

    if (imdbId.startsWith('tt')) {
        const introLookupSegments = await fetchIntroLookup(imdbId, season, episode);
        if (introLookupSegments) collected.push(...introLookupSegments);

        const mediaLookupSegments = await fetchMediaLookup(imdbId, season, episode);
        if (mediaLookupSegments) collected.push(...mediaLookupSegments);
    }

    // The MAL/ExternalSourceD branch is an intro source of last resort (and
    // its ID mapping costs external calls): only run it when no intro
    // has been found yet, mirroring the original chain's priority.
    const hasIntro = collected.some(s => s.label === 'Intro' || s.label === 'OP');
    if (!hasIntro) {
        const malId = await getMalId(imdbId);
        if (malId) {
            const malTimes = await fetchMalTimes(malId, episode);
            if (malTimes) collected.push(malTimes);

            const animeTimes = await fetchAnimeTimes(malId, episode, imdbId);
            if (animeTimes) collected.push(animeTimes);
        }
    }

    return collected;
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
const PERMISSION_GATED_PROVENANCE = new Set(['external-source']);

// The communityOnly read view: segments sourced from ExternalSource are
// excluded, because its terms require written permission for
// redistribution. Everything else is our own community data or data
// served under open licenses (ODbL / CC0 / public API terms) with
// attribution. Applied to the locally served set only; the upstream
// fallback chain never runs for this view.
function communitySubmittedOnly(segments) {
    return (segments || []).filter(s => !PERMISSION_GATED_PROVENANCE.has(String((s && s.source) || '').toLowerCase()));
}

// Partner views: named, per-integrator read views that return only
// segments from an allowlist of sources. The 'mystremio' view returns
// our own community submissions plus ExternalSourceF, and nothing else,
// so everything in it is incremental to what that integrator already
// serves from other datasets. Like communityOnly, the upstream
// fallback chain never runs for a partner view.
const PARTNER_VIEW_SOURCES = {
    mystremio: new Set(['user', 'device', 'external-source-f'])
};

function partnerViewOnly(segments, partner) {
    const allowed = PARTNER_VIEW_SOURCES[String(partner || '').toLowerCase()];
    if (!allowed) return segments || [];
    return (segments || []).filter(s => allowed.has(String((s && s.source) || '').toLowerCase()));
}

async function getSegmentsWithFallback(fullId, opts = {}) {
    if (opts && opts.partner) {
        const localOnly = await getSegments(fullId);
        return partnerViewOnly(localOnly, opts.partner);
    }
    if (opts && opts.communityOnly) {
        const localOnly = await getSegments(fullId);
        return communitySubmittedOnly(localOnly);
    }
    const local = await getSegments(fullId);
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

    const after = await getSegments(fullId);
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
        // controls (an API key named 'external-source-c' is a human submission).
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
    // source is a provenance class ('external-source', 'user', ...) and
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

    try {
        const docs = await skipRepository.getPendingModeration();
        docs.forEach(doc => {
            if (doc.segments) {
                doc.segments.forEach((seg, index) => {
                    if (softDeleteV2() && isDeletedSegment(seg)) return;
                    if (!seg.verified) pending.push({ fullId: doc.fullId, index, ...seg });
                    if (seg.reportCount > 0) reported.push({ fullId: doc.fullId, index, ...seg });
                });
            }
        });
    } catch (e) {
        log.error({ err: e }, 'Error fetching pending moderation');
    }

    return { pending, reported };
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

async function getSegmentsForShow(imdbId) {
    await ensureInit();
    try {
        return await skipRepository.getSegmentsForShow(imdbId);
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

// Catalog coverage for one show (player v2 search, SPEC section 6
// addition 1): how much of the show we track and how much of that
// carries skip data. Tracked episodes are the union of the catalog
// doc's episode keys (passed in as "s:e" strings) and the episodes
// the visible segment store knows; an episode counts as covered when
// at least one visible segment exists for it. A bare-id item (a
// movie) counts as its own single tracked episode.
async function getShowCoverage(imdbId, trackedEpisodeKeys = []) {
    const segments = await getSegmentsForShow(imdbId);
    const tracked = new Set();
    const seasons = new Set();
    for (const key of trackedEpisodeKeys || []) {
        const s = parseInt(String(key).split(':')[0], 10);
        if (!Number.isFinite(s)) continue;
        tracked.add(String(key));
        seasons.add(s);
    }
    const withSkips = new Set();
    let bareHasSkips = false;
    for (const seg of segments || []) {
        if (!seg || !seg.videoId) continue;
        if (seg.videoId === imdbId) { bareHasSkips = true; continue; }
        const parts = String(seg.videoId).split(':');
        if (parts.length < 3) continue;
        const key = `${parts[1]}:${parts[2]}`;
        const s = parseInt(parts[1], 10);
        if (!Number.isFinite(s)) continue;
        withSkips.add(key);
        tracked.add(key);
        seasons.add(s);
    }
    let episodesTracked = tracked.size;
    let episodesWithSkips = withSkips.size;
    if (episodesTracked === 0 && bareHasSkips) {
        episodesTracked = 1;
        episodesWithSkips = 1;
    }
    return { episodesWithSkips, episodesTracked, seasonsCovered: seasons.size };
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
    // Compatibility aliases: the standalone catalog-sync runner script is
    // bind-mounted into long-lived containers and still calls the old
    // export names; keep them working until those containers are replaced.
    fetchExternalSource: fetchMediaLookup,
    fetchExternalSourceDetailed: fetchMediaLookupDetailed,
    getAllSegments,
    getRecentSegments,
    getReviewQueue,
    getSegmentsForShow,
    getSegmentsForShowWithTimes,
    getShowCoverage,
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
    mergeSegments
};
