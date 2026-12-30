// External ID lookup for the public read endpoints: TMDB and
// TVDB IDs.
//
// Many clients (media servers, Stremio addons, Jellyfin and Kodi
// plugins) hold TMDB or TVDB show IDs, not IMDb IDs. This service
// translates the two provider ID forms of a read ID into the IMDb
// ID the rest of the read path already serves:
//
//   tmdb:<showId>:<season>:<episode> -> <imdbId>:<season>:<episode>
//   tvdb:<showId>:<season>:<episode> -> <imdbId>:<season>:<episode>
//   tmdb:<showId>  /  tvdb:<showId>   -> <imdbId>  (series/movie)
//
// TVDB seasons here are TVDB's default (official) episode order;
// DVD and absolute orders are not addressed by this form.
//
// Translation evidence is the externalIdMap collection, built
// from two public cross-reference sources:
//
// - the community anime ID cross-reference dataset (the Fribb
//   anime-lists full list), whose entries cross-reference TMDB,
//   TVDB and IMDb IDs per anime entry WITH the entry's season on
//   each provider. These yield season-level entries: one provider
//   season of one show proven to be one IMDb season.
// - Wikidata, whose items carry TMDB TV series IDs (P4983), TMDB
//   movie IDs (P4947) and TVDB series IDs (P4835) alongside IMDb
//   IDs (P345). These yield show-level entries: the provider show
//   as a whole is one IMDb show, and seasons/episodes addressed
//   under it keep their numbers.
//
// IntroHater's own catalog stores no TMDB or TVDB IDs (verified
// against the production catalog during development), so no
// first-party source exists; the two public sources above are
// the evidence, and where they disagree the entry is dropped.
//
// The build is intersected with the shows this service actually
// carries (catalog plus the segment store) before it is stored.
// The sources name hundreds of thousands of shows we hold no
// segments for; a provider lookup for one of those answers as an
// unknown ID whether or not a map entry exists, so baking them
// would grow the database for nothing. A show that joins the
// catalog picks its mappings up at the next daily refresh.
//
// The builder is deliberately strict, for the same reason the
// anime ID map is: a wrong translation serves the wrong show's
// segments, while an unmapped ID only ever serves the empty
// result an unknown IMDb ID gets.
//
// - an entry maps only when every source that speaks to it
//   resolves it to exactly one IMDb ID;
// - a provider season maps only when its season-level claim is
//   unique, its target (IMDb show, IMDb season) is not also
//   claimed by a different provider season of the same show
//   (the split-part ambiguity), and no show-level claim for the
//   same provider ID contradicts it;
// - a TMDB number that exists as both a TV series and a movie
//   with different IMDb targets is ambiguous as a bare ID and
//   stays unmapped (the episode form still resolves through the
//   TV series entry, since movies have no seasons).
//
// Anything else (unmapped, malformed, a namespace this service
// does not own) resolves to the ID unchanged, so those requests
// take exactly the code path they took before this feature
// existed, byte for byte. Resolution failures (database down,
// map not built yet) also resolve unchanged: the feature can
// only ever add answers, never change or break existing ones.
//
// The map refreshes from its sources at most once a day: once at
// boot via the prewarm pass, again on a slow interval, and lazily
// when a lookup finds the map empty or stale. No live third-party
// API is on the serving path. A refresh that cannot fetch BOTH
// sources keeps the previous map rather than shrinking coverage
// on a transient failure. Set EXTERNAL_ID_LOOKUP=off to disable
// translation without a redeploy.

const axios = require('axios');
const { LRUCache } = require('lru-cache');
const repository = require('../repositories/external-id-map.repository');
const { assertBuildWithinBudget } = require('../utils/build-budget');
const log = require('../utils/logger').server;

const FRIBB_URL = process.env.EXTERNAL_ID_FRIBB_URL
    || process.env.ANIME_ID_MAP_URL
    || 'https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json';
const SPARQL_URL = process.env.EXTERNAL_ID_SPARQL_URL
    || 'https://query.wikidata.org/sparql';
const REFRESH_TTL_MS = 24 * 60 * 60 * 1000;
const REFRESH_CHECK_MS = 6 * 60 * 60 * 1000;
// A build that produces fewer entries than this is treated as a
// broken download, never written over the previous map. The real
// sources yield well over one hundred thousand claims.
const MIN_ENTRIES = 5000;
const SPARQL_PAGE = 25000;
const SPARQL_MAX_PAGES = 12;
const USER_AGENT = 'IntroHaterExternalIdMap/1.0 (https://introhater.com)';

// Wikidata properties: IMDb ID, and the provider ID properties
// for TV series, movies, and TVDB series.
const SPARQL_QUERIES = [
    { provider: 'tmdb', mediaType: 'tv', property: 'P4983' },
    { provider: 'tmdb', mediaType: 'movie', property: 'P4947' },
    { provider: 'tvdb', mediaType: 'tv', property: 'P4835' }
];

const entryCache = new LRUCache({ max: 4000, ttl: 1000 * 60 * 10 });
const missCache = new LRUCache({ max: 4000, ttl: 1000 * 60 });

function uniqueImdbId(entry) {
    const raw = Array.isArray(entry && entry.imdb_id) ? entry.imdb_id : [];
    const ids = new Set(raw.filter(x => typeof x === 'string' && /^tt\d{7,10}$/.test(x)));
    return ids.size === 1 ? [...ids][0] : null;
}

function positiveInt(v) {
    return (Number.isInteger(v) && v > 0) ? v : null;
}

// Pure sources -> map entries transform (the strict rules in the
// header comment). `fribb` is the anime dataset array; `wikidata`
// is a flat list of { provider, mediaType, externalId, imdbId }
// rows. Exported for tests.
function buildEntries({ fribb, wikidata } = {}) {
    // Show-level claims: key -> Set of IMDb IDs.
    const showClaims = new Map();
    // Season-level claims: key -> { targets, claims }. The claim
    // count matters, not just the targets: two dataset entries
    // claiming the same provider season of the same show is the
    // split-part signature (each part numbers its episodes from
    // 1 again), so the claim is dropped even when both entries
    // name the same target.
    const seasonClaims = new Map();
    const claimShow = (provider, externalId, mediaType, imdbId) => {
        const key = `${provider}:${externalId}:${mediaType}`;
        if (!showClaims.has(key)) showClaims.set(key, new Set());
        showClaims.get(key).add(imdbId);
    };
    const claimSeason = (provider, externalId, providerSeason, imdbId, imdbSeason) => {
        const key = `${provider}:${externalId}:${providerSeason}`;
        if (!seasonClaims.has(key)) seasonClaims.set(key, { targets: new Set(), claims: 0 });
        const entry = seasonClaims.get(key);
        entry.targets.add(`${imdbId}|${imdbSeason}`);
        entry.claims++;
    };

    for (const row of wikidata || []) {
        if (!row || (row.provider !== 'tmdb' && row.provider !== 'tvdb')) continue;
        if (row.mediaType !== 'tv' && row.mediaType !== 'movie') continue;
        if (!positiveInt(row.externalId)) continue;
        if (typeof row.imdbId !== 'string' || !/^tt\d{7,10}$/.test(row.imdbId)) continue;
        claimShow(row.provider, row.externalId, row.mediaType, row.imdbId);
    }

    for (const e of fribb || []) {
        if (!e || typeof e !== 'object') continue;
        const imdbId = uniqueImdbId(e);
        if (!imdbId) continue;
        const tmdb = (e.themoviedb_id && typeof e.themoviedb_id === 'object') ? e.themoviedb_id : {};
        const tmdbTv = positiveInt(tmdb.tv);
        const tmdbMovie = positiveInt(tmdb.movie);
        const tvdbId = positiveInt(e.tvdb_id);
        if (e.type === 'MOVIE') {
            if (tmdbMovie) claimShow('tmdb', tmdbMovie, 'movie', imdbId);
        } else if (e.type === 'TV') {
            const s = (e.season && typeof e.season === 'object') ? e.season : {};
            const tvdbSeason = positiveInt(s.tvdb);
            if (!tvdbSeason) continue;
            // The provider season assignments must agree when both
            // are present; a disagreement drops the entry whole.
            if (s.tmdb !== undefined && s.tmdb !== null && s.tmdb !== s.tvdb) continue;
            const tmdbSeason = positiveInt(s.tmdb);
            if (tmdbTv) {
                claimShow('tmdb', tmdbTv, 'tv', imdbId);
                // A TMDB season claim needs the entry's own TMDB
                // season; the TVDB season is not evidence for it.
                if (tmdbSeason) claimSeason('tmdb', tmdbTv, tmdbSeason, imdbId, tvdbSeason);
            }
            if (tvdbId) {
                claimShow('tvdb', tvdbId, 'tv', imdbId);
                claimSeason('tvdb', tvdbId, tvdbSeason, imdbId, tvdbSeason);
            }
        }
    }

    const docs = [];
    const showImdbByKey = new Map();
    for (const [key, imdbIds] of showClaims) {
        if (imdbIds.size !== 1) continue;
        const [provider, externalId, mediaType] = key.split(':');
        const imdbId = [...imdbIds][0];
        showImdbByKey.set(`${provider}:${externalId}:${mediaType}`, imdbId);
        docs.push({
            _id: `${provider}:${externalId}:show:${mediaType}`,
            provider,
            externalId: parseInt(externalId, 10),
            kind: 'show',
            mediaType,
            imdbId,
            type: mediaType === 'movie' ? 'MOVIE' : 'TV'
        });
    }

    // Season claims: unique target, consistent with any show-level
    // claim for the same provider ID, and no two provider seasons
    // of one show claiming the same IMDb season.
    const seasonCandidates = [];
    for (const [key, claim] of seasonClaims) {
        if (claim.targets.size !== 1 || claim.claims !== 1) continue;
        const [provider, externalId, providerSeason] = key.split(':');
        const [imdbId, imdbSeason] = [...claim.targets][0].split('|');
        const showImdb = showImdbByKey.get(`${provider}:${externalId}:tv`);
        if (showImdb !== undefined && showImdb !== imdbId) continue;
        // A show-level claim that was itself ambiguous (dropped
        // above) also disqualifies the season claim: the sources
        // do not agree on what this provider ID is.
        const rawShowClaim = showClaims.get(`${provider}:${externalId}:tv`);
        if (rawShowClaim && rawShowClaim.size !== 1) continue;
        seasonCandidates.push({
            provider,
            externalId: parseInt(externalId, 10),
            providerSeason: parseInt(providerSeason, 10),
            imdbId,
            imdbSeason: parseInt(imdbSeason, 10)
        });
    }
    const targetCounts = new Map();
    for (const c of seasonCandidates) {
        const k = `${c.provider}:${c.externalId}|${c.imdbId}|${c.imdbSeason}`;
        targetCounts.set(k, (targetCounts.get(k) || 0) + 1);
    }
    for (const c of seasonCandidates) {
        const k = `${c.provider}:${c.externalId}|${c.imdbId}|${c.imdbSeason}`;
        if (targetCounts.get(k) !== 1) continue;
        docs.push({
            _id: `${c.provider}:${c.externalId}:s${c.providerSeason}`,
            provider: c.provider,
            externalId: c.externalId,
            kind: 'season',
            providerSeason: c.providerSeason,
            imdbId: c.imdbId,
            imdbSeason: c.imdbSeason,
            type: 'TV'
        });
    }
    return docs;
}

// One SPARQL page -> rows for one provider property. Throws on
// any failure; the caller treats a failed source as a failed
// refresh (the previous map stays).
async function fetchSparqlRows({ provider, mediaType, property }) {
    const rows = [];
    for (let page = 0; page < SPARQL_MAX_PAGES; page++) {
        const query = `SELECT ?imdb ?x WHERE { ?item wdt:P345 ?imdb; wdt:${property} ?x. } ORDER BY ?item LIMIT ${SPARQL_PAGE} OFFSET ${page * SPARQL_PAGE}`;
        const res = await axios.get(SPARQL_URL, {
            params: { query, format: 'json' },
            timeout: 90000,
            maxContentLength: 64 * 1024 * 1024,
            headers: { 'User-Agent': USER_AGENT, Accept: 'application/sparql-results+json' }
        });
        const bindings = res.data && res.data.results && Array.isArray(res.data.results.bindings)
            ? res.data.results.bindings
            : null;
        if (!bindings) throw new Error(`Wikidata SPARQL returned no bindings for ${property}`);
        for (const b of bindings) {
            const imdbId = b && b.imdb && typeof b.imdb.value === 'string' ? b.imdb.value : null;
            const externalId = b && b.x ? parseInt(b.x.value, 10) : NaN;
            if (!imdbId || !/^tt\d{7,10}$/.test(imdbId)) continue;
            if (!Number.isInteger(externalId) || externalId <= 0) continue;
            rows.push({ provider, mediaType, externalId, imdbId });
        }
        if (bindings.length < SPARQL_PAGE) break;
    }
    return rows;
}

let refreshInFlight = null;

async function refresh() {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
        const [fribbRes, ...sparqlPages] = await Promise.all([
            axios.get(FRIBB_URL, { timeout: 30000, maxContentLength: 64 * 1024 * 1024 }),
            ...SPARQL_QUERIES.map(q => fetchSparqlRows(q))
        ]);
        const wikidata = sparqlPages.flat();
        const built = buildEntries({ fribb: fribbRes.data, wikidata });
        // Intersect with the shows this service actually carries
        // before anything is stored: the sources name hundreds of
        // thousands of shows we hold no segments for, and lookups
        // for those answer as unknown IDs with or without a map
        // entry. An empty intersection (a broken read of our own
        // catalog) trips the floor below and keeps the old map.
        const ourShows = await repository.findOurShowIds();
        const docs = built.filter(d => ourShows.has(d.imdbId));
        // Budget guard: the stored map may hold a show entry plus
        // season entries per carried show (about 2.2x in practice),
        // never an unbounded multiple of the catalog it serves. A
        // build that escapes the intersect lands here and is
        // refused whole, like the floor below.
        assertBuildWithinBudget({
            label: 'external ID dataset', built: docs.length, source: ourShows.size, maxPerSource: 8
        });
        if (docs.length < MIN_ENTRIES) {
            throw new Error(`external ID dataset build produced ${docs.length} entries, below the ${MIN_ENTRIES} floor; keeping the previous map`);
        }
        const counts = {
            total: docs.length,
            tmdbShows: docs.filter(d => d.provider === 'tmdb' && d.kind === 'show').length,
            tvdbShows: docs.filter(d => d.provider === 'tvdb' && d.kind === 'show').length,
            tmdbSeasons: docs.filter(d => d.provider === 'tmdb' && d.kind === 'season').length,
            tvdbSeasons: docs.filter(d => d.provider === 'tvdb' && d.kind === 'season').length,
            wikidataRows: wikidata.length,
            ourShows: ourShows.size
        };
        await repository.replaceEntries(docs, new Date(), counts);
        entryCache.clear();
        missCache.clear();
        log.info(counts, 'External ID map refreshed');
        return docs.length;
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
            refresh().catch(e => log.warn({ err: e.message }, 'External ID map refresh failed; keeping the previous map'));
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

// The provider read-ID grammar: tmdb:<id> or tvdb:<id>, each with
// an optional :<season>:<episode> suffix (the provider's own
// season numbering; TVDB's default order). Anything else is not
// this service's to translate and returns null.
const EXTERNAL_READ_ID_PATTERN = /^(tmdb|tvdb):(\d{1,10})(?::(\d{1,3}):(\d{1,4}))?$/;

function parseExternalReadId(id) {
    if (typeof id !== 'string') return null;
    const m = EXTERNAL_READ_ID_PATTERN.exec(id.trim());
    if (!m) return null;
    const externalId = parseInt(m[2], 10);
    if (!Number.isInteger(externalId) || externalId <= 0) return null;
    let season = null;
    let episode = null;
    if (m[3] !== undefined) {
        season = parseInt(m[3], 10);
        episode = parseInt(m[4], 10);
        if (!Number.isInteger(season) || season < 0 || !Number.isInteger(episode) || episode < 1) return null;
    }
    return { provider: m[1], externalId, season, episode };
}

async function findSeasonEntry(provider, externalId, providerSeason) {
    const key = `${provider}:${externalId}:s${providerSeason}`;
    const cached = entryCache.get(key);
    if (cached !== undefined) return cached;
    if (missCache.has(key)) return null;
    const doc = await repository.findSeason(provider, externalId, providerSeason);
    if (doc) {
        const entry = { imdbId: doc.imdbId, imdbSeason: doc.imdbSeason };
        entryCache.set(key, entry);
        return entry;
    }
    missCache.set(key, true);
    return null;
}

async function findShowEntries(provider, externalId) {
    const key = `${provider}:${externalId}:shows`;
    const cached = entryCache.get(key);
    if (cached !== undefined) return cached;
    if (missCache.has(key)) return null;
    const docs = await repository.findShows(provider, externalId);
    if (docs && docs.length > 0) {
        const entries = docs.map(d => ({ mediaType: d.mediaType, imdbId: d.imdbId, type: d.type }));
        entryCache.set(key, entries);
        return entries;
    }
    missCache.set(key, true);
    return null;
}

// Translate a read ID into the IMDb ID the read path serves, or
// return it unchanged when it is not a resolvable provider ID.
// See the header comment for the contract.
async function resolveReadId(id) {
    if (typeof id !== 'string') return id;
    if (process.env.EXTERNAL_ID_LOOKUP === 'off') return id;
    const parsed = parseExternalReadId(id);
    if (!parsed) return id;
    try {
        if (parsed.season !== null) {
            // Episode form: a proven season entry first, then the
            // TV show entry with the numbers kept as addressed.
            const seasonEntry = await findSeasonEntry(parsed.provider, parsed.externalId, parsed.season);
            if (seasonEntry) return `${seasonEntry.imdbId}:${seasonEntry.imdbSeason}:${parsed.episode}`;
            const shows = await findShowEntries(parsed.provider, parsed.externalId);
            const tv = shows ? shows.find(s => s.mediaType === 'tv') : null;
            if (tv) return `${tv.imdbId}:${parsed.season}:${parsed.episode}`;
            startRefresher();
            ensureFresh().catch(() => { });
            return id;
        }
        // Bare series/movie root: every entry for this provider ID
        // (show entries, plus season entries as a fallback) must
        // agree on one IMDb ID.
        const shows = await findShowEntries(parsed.provider, parsed.externalId);
        const imdbIds = new Set((shows || []).map(s => s.imdbId));
        if (imdbIds.size === 0) {
            const seasons = await repository.findSeasons(parsed.provider, parsed.externalId);
            for (const d of seasons || []) imdbIds.add(d.imdbId);
        }
        if (imdbIds.size === 1) return [...imdbIds][0];
        if (imdbIds.size === 0) {
            startRefresher();
            ensureFresh().catch(() => { });
        }
        return id;
    } catch (e) {
        log.warn({ err: e.message, id }, 'External ID resolution failed; serving the ID untranslated');
        return id;
    }
}

module.exports = {
    buildEntries,
    parseExternalReadId,
    resolveReadId,
    refresh,
    ensureFresh,
    startRefresher,
    FRIBB_URL,
    SPARQL_URL,
    SPARQL_QUERIES
};
