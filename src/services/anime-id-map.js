// Anime ID lookup for the public read endpoints.
//
// Anime clients (Stremio anime addons, MAL/AniList-native catalogs)
// hold MyAnimeList or AniList entry IDs, not IMDb IDs. This service
// translates the two anime ID forms of a read ID into the IMDb ID
// the rest of the read path already serves:
//
//   mal:<malId>:<episode>        ->  <imdbId>:<season>:<episode>
//   anilist:<anilistId>:<episode> ->  <imdbId>:<season>:<episode>
//   mal:<malId>  /  anilist:<anilistId>  ->  <imdbId>  (series/movie)
//
// The episode number is the number inside the anime entry (the
// entry's own episode 1, 2, 3...), never an IMDb episode number:
// each entry maps to exactly one IMDb season, and the entry's
// episodes are that season's episodes in order.
//
// Translation evidence is the animeIdMap collection, built from
// the community anime ID cross-reference dataset (the Fribb
// anime-lists full list, which cross-references MAL, AniList,
// AniDB, Kitsu, TMDB, TVDB and IMDb IDs per entry, with the
// entry's season on TVDB and TMDB). The builder is deliberately
// strict, because a wrong translation serves the wrong season's
// segments while an unmapped ID only ever serves the empty result
// an unknown IMDb ID gets:
//
// - the entry must carry exactly one distinct IMDb ID;
// - TV entries need a season number, and the TVDB and TMDB season
//   assignments must agree when both are present;
// - a (show, season) pair claimed by more than one TV entry is
//   dropped entirely: split parts of one season (a second cour, a
//   "Part 2" entry) number their episodes from 1 again, so without
//   an episode offset no entry of the pair can be aligned safely;
// - only TV and MOVIE entries are mapped (specials, OVAs and other
//   types have no reliable season home);
// - movies map to their bare IMDb ID (episode 1 or no episode).
//
// Anything else (unmapped, malformed, a namespace this service
// does not own) resolves to the ID unchanged, so those requests
// take exactly the code path they took before this feature
// existed, byte for byte. Resolution failures (database down,
// map not built yet) also resolve unchanged: the feature can
// only ever add answers, never change or break existing ones.
//
// The map refreshes from the dataset at most once a day: once at
// boot via the prewarm pass, again on a slow interval, and lazily
// when a lookup finds the map empty or stale. No live third-party
// API is on the serving path (AniList and Kitsu are reachable from
// production and were verified during development, but the
// dataset already cross-references AniList IDs, so a request
// never waits on an outside service). Set ANIME_ID_LOOKUP=off to
// disable translation without a redeploy.

const axios = require('axios');
const { LRUCache } = require('lru-cache');
const repository = require('../repositories/anime-id-map.repository');
const { assertBuildWithinBudget } = require('../utils/build-budget');
const log = require('../utils/logger').server;

const DATASET_URL = process.env.ANIME_ID_MAP_URL
    || 'https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json';
const REFRESH_TTL_MS = 24 * 60 * 60 * 1000;
const REFRESH_CHECK_MS = 6 * 60 * 60 * 1000;
// A build that produces fewer entries than this is treated as a
// broken download, never written over the previous map. The real
// dataset yields several thousand entries under the strict rules.
const MIN_ENTRIES = 1000;

const entryCache = new LRUCache({ max: 2000, ttl: 1000 * 60 * 10 });
const missCache = new LRUCache({ max: 2000, ttl: 1000 * 60 });
// Reverse lookups (IMDb ID -> the show's mapped entries) for the
// catalog pages; same TTL shape as the forward entry cache.
const imdbEntriesCache = new LRUCache({ max: 2000, ttl: 1000 * 60 * 10 });

function uniqueImdbId(entry) {
    const raw = Array.isArray(entry && entry.imdb_id) ? entry.imdb_id : [];
    const ids = new Set(raw.filter(x => typeof x === 'string' && /^tt\d{7,10}$/.test(x)));
    return ids.size === 1 ? [...ids][0] : null;
}

// Pure dataset -> map entries transform (the strict rules in the
// header comment). Exported for tests.
function buildEntries(dataset) {
    if (!Array.isArray(dataset)) return [];
    const tvClaims = new Map();
    const candidates = [];
    for (const e of dataset) {
        if (!e || typeof e !== 'object') continue;
        const malId = e.mal_id;
        if (!Number.isInteger(malId) || malId <= 0) continue;
        const imdbId = uniqueImdbId(e);
        if (!imdbId) continue;
        const anilistId = (Number.isInteger(e.anilist_id) && e.anilist_id > 0)
            ? e.anilist_id
            : null;
        if (e.type === 'MOVIE') {
            candidates.push({ malId, anilistId, imdbId, season: null, type: 'MOVIE' });
        } else if (e.type === 'TV') {
            const s = (e.season && typeof e.season === 'object') ? e.season : {};
            const tvdb = s.tvdb;
            const tmdb = s.tmdb;
            if (!Number.isInteger(tvdb) || tvdb < 1) continue;
            if (tmdb !== undefined && tmdb !== null && tmdb !== tvdb) continue;
            const key = `${imdbId}|${tvdb}`;
            tvClaims.set(key, (tvClaims.get(key) || 0) + 1);
            candidates.push({ malId, anilistId, imdbId, season: tvdb, type: 'TV', claimKey: key });
        }
    }
    const seenMal = new Set();
    const out = [];
    for (const c of candidates) {
        if (c.type === 'TV' && tvClaims.get(c.claimKey) !== 1) continue;
        if (seenMal.has(c.malId)) continue;
        seenMal.add(c.malId);
        out.push({
            malId: c.malId,
            anilistId: c.anilistId,
            imdbId: c.imdbId,
            season: c.season,
            type: c.type
        });
    }
    return out;
}

let refreshInFlight = null;

async function refresh() {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
        const res = await axios.get(DATASET_URL, {
            timeout: 30000,
            maxContentLength: 64 * 1024 * 1024
        });
        const entries = buildEntries(res.data);
        // Budget guard: buildEntries yields at most one entry per
        // dataset row by construction, so a build larger than its
        // own download means the transform changed shape; refuse
        // it whole rather than bake the surprise.
        assertBuildWithinBudget({
            label: 'anime ID dataset',
            built: entries.length,
            source: Array.isArray(res.data) ? res.data.length : 0,
            maxPerSource: 1
        });
        if (entries.length < MIN_ENTRIES) {
            throw new Error(`anime ID dataset build produced ${entries.length} entries, below the ${MIN_ENTRIES} floor; keeping the previous map`);
        }
        await repository.replaceEntries(entries, new Date());
        entryCache.clear();
        missCache.clear();
        imdbEntriesCache.clear();
        log.info({ entries: entries.length }, 'Anime ID map refreshed');
        return entries.length;
    })();
    try {
        return await refreshInFlight;
    } finally {
        refreshInFlight = null;
    }
}

// Kick a background refresh when the map is empty or older than
// the TTL. Never blocks the caller and never throws: lookups
// against a stale or empty map simply miss until a build lands.
async function ensureFresh() {
    try {
        const meta = await repository.getMeta();
        const stale = !meta || !meta.refreshedAt
            || (Date.now() - new Date(meta.refreshedAt).getTime() > REFRESH_TTL_MS);
        const empty = stale ? false : (await repository.countEntries()) === 0;
        if (stale || empty) {
            refresh().catch(e => log.warn({ err: e.message }, 'Anime ID map refresh failed; keeping the previous map'));
            return false;
        }
        return true;
    } catch {
        return false;
    }
}

let refresherStarted = false;
function startRefresher() {
    if (refresherStarted) return;
    refresherStarted = true;
    const timer = setInterval(() => { ensureFresh().catch(() => { }); }, REFRESH_CHECK_MS);
    if (typeof timer.unref === 'function') timer.unref();
}

// The anime read-ID grammar: mal:<id> or anilist:<id>, each with
// an optional :<episode> suffix (the episode number inside the
// entry). Anything else, including the legacy four-part prefixed
// form (mal:<id>:<season>:<episode>), is not this service's to
// translate and returns null.
const ANIME_READ_ID_PATTERN = /^(mal|anilist):(\d{1,10})(?::(\d{1,4}))?$/;

function parseAnimeReadId(id) {
    if (typeof id !== 'string') return null;
    const m = ANIME_READ_ID_PATTERN.exec(id.trim());
    if (!m) return null;
    const externalId = parseInt(m[2], 10);
    if (!Number.isInteger(externalId) || externalId <= 0) return null;
    let episode = null;
    if (m[3] !== undefined) {
        episode = parseInt(m[3], 10);
        if (!Number.isInteger(episode) || episode < 1) return null;
    }
    return { namespace: m[1], externalId, episode };
}

async function findEntry(namespace, externalId) {
    const key = `${namespace}:${externalId}`;
    const cached = entryCache.get(key);
    if (cached !== undefined) return cached;
    if (missCache.has(key)) return null;
    const doc = namespace === 'mal'
        ? await repository.findByMalId(externalId)
        : await repository.findByAnilistId(externalId);
    if (doc) {
        const entry = {
            malId: doc.malId,
            anilistId: doc.anilistId,
            imdbId: doc.imdbId,
            season: doc.season,
            type: doc.type
        };
        entryCache.set(key, entry);
        return entry;
    }
    missCache.set(key, true);
    return null;
}

// Translate a read ID into the IMDb ID the read path serves, or
// return it unchanged when it is not a resolvable anime ID. See
// the header comment for the contract.
async function resolveReadId(id) {
    if (typeof id !== 'string') return id;
    if (process.env.ANIME_ID_LOOKUP === 'off') return id;
    const parsed = parseAnimeReadId(id);
    if (!parsed) return id;
    try {
        const entry = await findEntry(parsed.namespace, parsed.externalId);
        if (!entry) {
            // The map may simply not be built yet on a cold
            // process; make sure a build is under way and the
            // refresher is running, then let this request take
            // the unknown-ID path.
            startRefresher();
            ensureFresh().catch(() => { });
            return id;
        }
        if (entry.type === 'MOVIE') {
            if (parsed.episode !== null && parsed.episode !== 1) return id;
            return entry.imdbId;
        }
        if (parsed.episode === null) return entry.imdbId;
        return `${entry.imdbId}:${entry.season}:${parsed.episode}`;
    } catch (e) {
        log.warn({ err: e.message, id }, 'Anime ID resolution failed; serving the ID untranslated');
        return id;
    }
}

const IMDB_ID_PATTERN = /^tt\d{7,10}$/;

// Reverse lookup for the catalog show pages: the mapped anime
// entries for one IMDb show or movie, as
// { malId, anilistId, season, type } sorted by season (movies,
// season null, first; malId breaks ties so the order is stable).
// Only entries in the map can appear, and the map only carries
// entries whose season alignment was proven at build time, so
// what renders here is exactly what the read endpoints resolve.
// Anything unmapped, malformed, disabled via ANIME_ID_LOOKUP=off,
// or briefly unreadable returns an empty list, and the catalog
// renders the show exactly as it did before this existed.
async function getEntriesForImdbId(imdbId) {
    if (typeof imdbId !== 'string' || !IMDB_ID_PATTERN.test(imdbId)) return [];
    if (process.env.ANIME_ID_LOOKUP === 'off') return [];
    const cached = imdbEntriesCache.get(imdbId);
    if (cached !== undefined) return cached;
    try {
        const docs = await repository.findByImdbId(imdbId);
        const entries = (docs || [])
            .map(d => ({ malId: d.malId, anilistId: d.anilistId, season: d.season, type: d.type }))
            .sort((a, b) => ((a.season || 0) - (b.season || 0)) || (a.malId - b.malId));
        imdbEntriesCache.set(imdbId, entries);
        if (entries.length === 0) {
            // Same cold-map self-heal as the forward path: make
            // sure a build is under way, then answer empty.
            startRefresher();
            ensureFresh().catch(() => { });
        }
        return entries;
    } catch (e) {
        log.warn({ err: e.message, imdbId }, 'Anime ID reverse lookup failed; serving no anime IDs');
        return [];
    }
}

module.exports = {
    buildEntries,
    parseAnimeReadId,
    resolveReadId,
    getEntriesForImdbId,
    refresh,
    ensureFresh,
    startRefresher,
    DATASET_URL
};
