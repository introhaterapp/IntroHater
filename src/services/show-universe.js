// The show universe: every television series the public
// cross-reference record knows about, whether or not IntroHater
// carries segments for it yet. It backs the universal show pages
// (/show/<id>): a carried show's page renders from the catalog,
// and a show we do not carry yet still gets a real page, framed
// as part of the public work queue, instead of a 404.
//
// Source: Wikidata, the same evidence base the external ID map
// (arm109) is built from. Three SPARQL sets, each carrying the
// item's English label and first year alongside its IDs. The
// year coalesces inception (P571), start time (P580, where most
// series carry it), and publication date (P577):
//
// - items with a TMDB TV series ID (P4983), with their IMDb
//   (P345) and TVDB (P4835) IDs where Wikidata has them;
// - items with a TVDB series ID (P4835), likewise;
// - television-series items (P31/P279* Q5398426) with an IMDb ID
//   but neither provider ID, so IMDb-only series are in the
//   universe too.
//
// TMDB's own daily ID export was considered and rejected as the
// universe source: it carries no year and no IMDb or TVDB ID for
// any entry, and its titles are original-language names, so most
// entries would fail this service's minimum (an addressable
// identity that resolves through our ID maps, plus a title and a
// year). TVDB proper needs an API key we do not hold.
//
// Storage discipline: the universe lives IN MEMORY ONLY. Nothing
// is written to the database: Atlas headroom is spoken for by the
// segment store and the lookup caches, and a hundred thousand
// minimal show records would eat it for a dataset that rebuilds
// from its public source in minutes. The build runs in the
// background at boot (kicked from the prewarm pass), refreshes at
// most once a day, and keeps the previous build whenever a
// refresh fails or comes back implausibly small, exactly like the
// ID maps. Until the first build lands, universe lookups simply
// miss: carried shows are unaffected (their pages read the
// catalog), and an unbuilt universe only ever means a show page
// answers 404 the way it did before this feature existed. Set
// SHOW_UNIVERSE=off to disable the build and the lookups without
// a redeploy.
//
// Strictness, for the same reason as the ID maps: a wrong link
// between IDs would send a visitor to the wrong show's page,
// while a missing link only costs a redirect. So a provider ID
// claimed by two Wikidata items that disagree about the show's
// IMDb ID is dropped from that provider's index (the items stay
// reachable by their other IDs), and an item whose own rows
// disagree about one of its IDs keeps the record with that ID
// left blank.

const axios = require('axios');
const log = require('../utils/logger').server;

const SPARQL_URL = process.env.SHOW_UNIVERSE_SPARQL_URL
    || 'https://query.wikidata.org/sparql';
const REFRESH_TTL_MS = 24 * 60 * 60 * 1000;
const REFRESH_CHECK_MS = 6 * 60 * 60 * 1000;
// A build that produces fewer records than this is treated as a
// broken download, never swapped in over the previous build. The
// real source yields on the order of one hundred thousand series.
const MIN_RECORDS = parseInt(process.env.SHOW_UNIVERSE_MIN_RECORDS, 10) || 50000;
const SPARQL_PAGE = 25000;
const SPARQL_MAX_PAGES = 8;
const USER_AGENT = 'IntroHaterShowUniverse/1.0 (https://introhater.com)';

const QUERY_SETS = [
    { key: 'tmdb', property: 'P4983' },
    { key: 'tvdb', property: 'P4835' },
    { key: 'imdb', property: null }
];

function sparqlFor({ property }) {
    const labelService = 'SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }';
    // The year: inception (P571) where stated, else the series
    // start time (P580), which is where most TV series on
    // Wikidata carry their first year (82 percent of the
    // TMDB-anchored set, against under 1 percent for P571
    // alone), else the publication date (P577).
    const yearBind = 'OPTIONAL { ?item wdt:P571 ?d1. } OPTIONAL { ?item wdt:P580 ?d2. } '
        + 'OPTIONAL { ?item wdt:P577 ?d3. } BIND(COALESCE(?d1, ?d2, ?d3) AS ?inception) ';
    if (property) {
        return `SELECT ?item ?imdb ?tmdb ?tvdb ?inception ?itemLabel WHERE { ?item wdt:${property} ?anchor. `
            + 'OPTIONAL { ?item wdt:P345 ?imdb. } OPTIONAL { ?item wdt:P4983 ?tmdb. } '
            + 'OPTIONAL { ?item wdt:P4835 ?tvdb. } '
            + `${yearBind} ${labelService} } ORDER BY ?item`;
    }
    // IMDb-only television series: an IMDb ID and the TV-series
    // class, with neither provider ID (those items arrive with
    // the two sets above).
    return 'SELECT ?item ?imdb ?inception ?itemLabel WHERE { ?item wdt:P345 ?imdb; '
        + 'wdt:P31/wdt:P279* wd:Q5398426. '
        + 'FILTER NOT EXISTS { ?item wdt:P4983 ?anyTmdb. } '
        + 'FILTER NOT EXISTS { ?item wdt:P4835 ?anyTvdb. } '
        + `${yearBind} ${labelService} } ORDER BY ?item`;
}

function yearOf(inception) {
    if (typeof inception !== 'string') return null;
    const m = /^(\d{4})/.exec(inception);
    if (!m) return null;
    const year = parseInt(m[1], 10);
    return year >= 1900 && year <= 2100 ? year : null;
}

function cleanImdbId(v) {
    return typeof v === 'string' && /^tt\d{7,10}$/.test(v) ? v : null;
}

function cleanProviderId(v) {
    const n = typeof v === 'number' ? v : parseInt(v, 10);
    return Number.isInteger(n) && n > 0 ? n : null;
}

// Pure rows -> universe transform. `sets` is an array of row
// arrays, one per SPARQL set; a row is { item, imdbId, tmdbId,
// tvdbId, title, year } with any field nullable. Rows for one
// Wikidata item merge into one record. Exported for tests.
function buildRecords(sets) {
    const byItem = new Map();
    for (const rows of sets || []) {
        for (const row of rows || []) {
            if (!row || typeof row.item !== 'string' || !row.item) continue;
            let acc = byItem.get(row.item);
            if (!acc) {
                acc = { imdb: new Set(), tmdb: new Set(), tvdb: new Set(), title: null, year: null };
                byItem.set(row.item, acc);
            }
            const imdbId = cleanImdbId(row.imdbId);
            if (imdbId) acc.imdb.add(imdbId);
            const tmdbId = cleanProviderId(row.tmdbId);
            if (tmdbId) acc.tmdb.add(tmdbId);
            const tvdbId = cleanProviderId(row.tvdbId);
            if (tvdbId) acc.tvdb.add(tvdbId);
            if (!acc.title && typeof row.title === 'string' && row.title.trim()) {
                acc.title = row.title.trim();
            }
            if (acc.year === null) {
                const y = yearOf(row.inception) ?? (Number.isInteger(row.year) ? row.year : null);
                if (y !== null && y >= 1900 && y <= 2100) acc.year = y;
            }
        }
    }

    const records = [];
    for (const acc of byItem.values()) {
        const record = {
            imdbId: acc.imdb.size === 1 ? [...acc.imdb][0] : null,
            tmdbId: acc.tmdb.size === 1 ? [...acc.tmdb][0] : null,
            tvdbId: acc.tvdb.size === 1 ? [...acc.tvdb][0] : null,
            title: acc.title,
            year: acc.year
        };
        if (!record.imdbId && !record.tmdbId && !record.tvdbId) continue;
        records.push(record);
    }

    // Indexes. A provider or IMDb ID claimed by records that
    // disagree about the show's IMDb identity is ambiguous and
    // is dropped from that index; records that agree (duplicate
    // Wikidata items for one show) share the richer record.
    const buildIndex = (keyOf) => {
        const claims = new Map();
        for (const record of records) {
            const key = keyOf(record);
            if (key === null || key === undefined) continue;
            if (!claims.has(key)) claims.set(key, []);
            claims.get(key).push(record);
        }
        const index = new Map();
        for (const [key, claimants] of claims) {
            const imdbIds = new Set(claimants.map(r => r.imdbId).filter(Boolean));
            if (imdbIds.size > 1) continue;
            claimants.sort((a, b) =>
                ((b.imdbId ? 1 : 0) + (b.tmdbId ? 1 : 0) + (b.tvdbId ? 1 : 0) + (b.title ? 1 : 0))
                - ((a.imdbId ? 1 : 0) + (a.tmdbId ? 1 : 0) + (a.tvdbId ? 1 : 0) + (a.title ? 1 : 0)));
            index.set(key, claimants[0]);
        }
        return index;
    };

    return {
        records,
        byImdb: buildIndex(r => r.imdbId),
        byTmdb: buildIndex(r => r.tmdbId),
        byTvdb: buildIndex(r => r.tvdbId)
    };
}

// One SPARQL set -> normalized rows. Throws on any failure; the
// caller treats a failed source as a failed refresh (the
// previous build stays).
async function fetchSetRows(setDef) {
    const rows = [];
    const baseQuery = sparqlFor(setDef);
    for (let page = 0; page < SPARQL_MAX_PAGES; page++) {
        const query = `${baseQuery} LIMIT ${SPARQL_PAGE} OFFSET ${page * SPARQL_PAGE}`;
        const res = await axios.get(SPARQL_URL, {
            params: { query, format: 'json' },
            timeout: 120000,
            maxContentLength: 64 * 1024 * 1024,
            headers: { 'User-Agent': USER_AGENT, Accept: 'application/sparql-results+json' }
        });
        const bindings = res.data && res.data.results && Array.isArray(res.data.results.bindings)
            ? res.data.results.bindings
            : null;
        if (!bindings) throw new Error(`Wikidata SPARQL returned no bindings for set ${setDef.key}`);
        for (const b of bindings) {
            const val = (k) => (b && b[k] && typeof b[k].value === 'string' ? b[k].value : null);
            rows.push({
                item: val('item'),
                imdbId: val('imdb'),
                tmdbId: val('tmdb'),
                tvdbId: val('tvdb'),
                title: val('itemLabel'),
                inception: val('inception')
            });
        }
        if (bindings.length < SPARQL_PAGE) break;
    }
    return rows;
}

let current = null;
let refreshInFlight = null;

async function refresh() {
    if (process.env.SHOW_UNIVERSE === 'off') return 0;
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
        const sets = await Promise.all(QUERY_SETS.map(s => fetchSetRows(s)));
        const built = buildRecords(sets);
        if (built.records.length < MIN_RECORDS) {
            throw new Error(`show universe build produced ${built.records.length} records, below the ${MIN_RECORDS} floor; keeping the previous build`);
        }
        current = {
            ...built,
            builtAt: new Date(),
            counts: {
                total: built.records.length,
                withImdb: built.byImdb.size,
                withTmdb: built.byTmdb.size,
                withTvdb: built.byTvdb.size,
                withYear: built.records.filter(r => r.year !== null).length,
                withTitle: built.records.filter(r => r.title !== null).length
            }
        };
        log.info(current.counts, 'Show universe refreshed');
        return current.records.length;
    })();
    try {
        return await refreshInFlight;
    } finally {
        refreshInFlight = null;
    }
}

// Kick a background refresh when the universe is unbuilt or
// older than the TTL. Never blocks the caller and never throws:
// lookups against an unbuilt universe simply miss until a build
// lands.
async function ensureFresh() {
    if (process.env.SHOW_UNIVERSE === 'off') return false;
    try {
        const stale = !current || !current.builtAt
            || (Date.now() - current.builtAt.getTime() > REFRESH_TTL_MS);
        if (stale) {
            refresh().catch(e => log.warn({ err: e.message }, 'Show universe refresh failed; keeping the previous build'));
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

function enabled() {
    return process.env.SHOW_UNIVERSE !== 'off';
}

function getByImdb(imdbId) {
    if (!enabled() || !current) return null;
    return current.byImdb.get(imdbId) || null;
}

function getByTmdb(tmdbId) {
    if (!enabled() || !current) return null;
    return current.byTmdb.get(tmdbId) || null;
}

function getByTvdb(tvdbId) {
    if (!enabled() || !current) return null;
    return current.byTvdb.get(tvdbId) || null;
}

function getStats() {
    if (!current) return { built: false, total: 0, builtAt: null, counts: null };
    return { built: true, total: current.records.length, builtAt: current.builtAt, counts: current.counts };
}

module.exports = {
    buildRecords,
    sparqlFor,
    yearOf,
    refresh,
    ensureFresh,
    startRefresher,
    getByImdb,
    getByTmdb,
    getByTvdb,
    getStats,
    QUERY_SETS,
    MIN_RECORDS
};
