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
// Storage discipline: the universe lives in memory and is never
// written to the database: Atlas headroom is spoken for by the
// segment store and the lookup caches, and a hundred thousand
// minimal show records would eat it for a dataset that rebuilds
// from its public source in minutes. The one persistence it does
// keep is a snapshot of the last good build on the host's local
// disk (SHOW_UNIVERSE_SNAPSHOT_PATH, default
// /data/show-universe-snapshot.json, a directory the deploy mounts
// into the container): a fresh container loads the snapshot at
// boot, so universe-only pages resolve within seconds of a
// restart instead of waiting minutes for a rebuild, and the
// background refresh then brings it current. The snapshot is a
// cache, never a source of truth: it is held to the same record
// floor and ID hygiene as a live build, a stale one simply
// triggers the normal refresh, and if the file is missing or
// unwritable the service behaves exactly as it did before
// snapshots existed. The build runs in the background at boot
// (kicked from the prewarm pass), refreshes at most once a day,
// and keeps the previous build whenever a refresh fails or comes
// back implausibly small, exactly like the ID maps. While no
// build has landed yet, a boot retry chain keeps retrying the
// build with backoff instead of waiting for a page lookup to
// trigger the next attempt. Until the first build lands,
// universe lookups simply miss: carried shows are unaffected
// (their pages read the catalog), and an unbuilt universe only
// ever means a show page answers 404 the way it did before this
// feature existed. Set SHOW_UNIVERSE=off to disable the build,
// the snapshot, and the lookups without a redeploy.
//
// Strictness, for the same reason as the ID maps: a wrong link
// between IDs would send a visitor to the wrong show's page,
// while a missing link only costs a redirect. So a provider ID
// claimed by two Wikidata items that disagree about the show's
// IMDb ID is dropped from that provider's index (the items stay
// reachable by their other IDs), and an item whose own rows
// disagree about one of its IDs keeps the record with that ID
// left blank.

const fs = require('fs');
const path = require('path');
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
const SNAPSHOT_PATH = process.env.SHOW_UNIVERSE_SNAPSHOT_PATH
    || '/data/show-universe-snapshot.json';
// Boot retry: while no build has ever landed in this process, a
// failed build is retried on a doubling delay instead of waiting
// for a page lookup to trigger the next attempt. The chain stops
// the moment a build lands; the periodic refresher governs from
// there.
const BOOT_RETRY_INITIAL_MS = parseInt(process.env.SHOW_UNIVERSE_BOOT_RETRY_MS, 10) || 20000;
const BOOT_RETRY_MAX_MS = 10 * 60 * 1000;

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

    return indexRecords(records);
}

// Indexes over a merged record list, shared by the live build
// and the snapshot loader so both apply identical strictness. A
// provider or IMDb ID claimed by records that disagree about the
// show's IMDb identity is ambiguous and is dropped from that
// index; records that agree (duplicate Wikidata items for one
// show) share the richer record.
function indexRecords(records) {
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

function countsOf(built) {
    return {
        total: built.records.length,
        withImdb: built.byImdb.size,
        withTmdb: built.byTmdb.size,
        withTvdb: built.byTvdb.size,
        withYear: built.records.filter(r => r.year !== null).length,
        withTitle: built.records.filter(r => r.title !== null).length
    };
}

// Persist the build just swapped in, so the next fresh container
// can serve the universe from disk within seconds of boot. The
// write is atomic (temp file, then rename) and best-effort: a
// host without the snapshot mount simply runs without one, the
// way this service always did.
function persistSnapshot() {
    if (process.env.SHOW_UNIVERSE === 'off' || !current) return;
    try {
        const payload = JSON.stringify({ builtAt: current.builtAt.toISOString(), records: current.records });
        const tmpPath = `${SNAPSHOT_PATH}.tmp-${process.pid}`;
        fs.mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true });
        fs.writeFileSync(tmpPath, payload);
        fs.renameSync(tmpPath, SNAPSHOT_PATH);
    } catch (e) {
        log.warn({ err: e.message }, 'Show universe snapshot write failed; continuing in memory only');
    }
}

let snapshotLoadAttempted = false;

// Load the last good build from the disk snapshot, if one is
// there. One-shot per process: the point is the first seconds of
// a fresh container, and a missing or unusable file is a normal
// state (first ever boot, no mount), not an error worth
// re-checking on every lookup. The snapshot is held to the same
// floor and ID hygiene as a live build, and its builtAt is
// preserved, so a stale snapshot serves immediately and still
// triggers the normal background refresh.
function loadSnapshot() {
    if (process.env.SHOW_UNIVERSE === 'off') return false;
    if (current) return true;
    if (snapshotLoadAttempted) return false;
    snapshotLoadAttempted = true;
    let parsed;
    try {
        parsed = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
    } catch {
        return false;
    }
    const raw = parsed && Array.isArray(parsed.records) ? parsed.records : null;
    if (!raw || raw.length < MIN_RECORDS) {
        log.warn({ found: raw ? raw.length : 0 }, 'Show universe snapshot is missing records or below the floor; ignoring it');
        return false;
    }
    const records = [];
    for (const r of raw) {
        if (!r || typeof r !== 'object') continue;
        const record = {
            imdbId: cleanImdbId(r.imdbId),
            tmdbId: cleanProviderId(r.tmdbId),
            tvdbId: cleanProviderId(r.tvdbId),
            title: typeof r.title === 'string' && r.title.trim() ? r.title.trim() : null,
            year: Number.isInteger(r.year) && r.year >= 1900 && r.year <= 2100 ? r.year : null
        };
        if (!record.imdbId && !record.tmdbId && !record.tvdbId) continue;
        records.push(record);
    }
    if (records.length < MIN_RECORDS) {
        log.warn({ found: records.length }, 'Show universe snapshot shrank below the floor once cleaned; ignoring it');
        return false;
    }
    const built = indexRecords(records);
    const parsedDate = parsed.builtAt ? new Date(parsed.builtAt) : null;
    const builtAt = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : new Date(0);
    current = { ...built, builtAt, counts: countsOf(built) };
    log.info({ total: records.length, builtAt }, 'Show universe loaded from snapshot');
    return true;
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
        current = { ...built, builtAt: new Date(), counts: countsOf(built) };
        log.info(current.counts, 'Show universe refreshed');
        persistSnapshot();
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
        if (!current) loadSnapshot();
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
    loadSnapshot();
    const timer = setInterval(() => { ensureFresh().catch(() => { }); }, REFRESH_CHECK_MS);
    if (typeof timer.unref === 'function') timer.unref();
    scheduleBootRetry(BOOT_RETRY_INITIAL_MS);
}

let bootRetryTimer = null;

// While the universe has never been built in this process, keep
// retrying the build on a doubling delay (20s, 40s, 80s, and so
// on, up to 10 minutes) instead of waiting for a page lookup to
// trigger the next attempt. The chain ends as soon as any build
// lands, however it got there; the periodic refresher and the
// snapshot govern from then on.
function scheduleBootRetry(delayMs) {
    if (bootRetryTimer || current || process.env.SHOW_UNIVERSE === 'off') return;
    bootRetryTimer = setTimeout(() => {
        bootRetryTimer = null;
        if (current || process.env.SHOW_UNIVERSE === 'off') return;
        refresh()
            .then(() => { })
            .catch(e => {
                if (current) return;
                const nextDelay = Math.min(delayMs * 2, BOOT_RETRY_MAX_MS);
                log.warn({ err: e.message, retryInMs: nextDelay }, 'Show universe boot build failed; retrying with backoff');
                scheduleBootRetry(nextDelay);
            });
    }, delayMs);
    if (typeof bootRetryTimer.unref === 'function') bootRetryTimer.unref();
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
    indexRecords,
    sparqlFor,
    yearOf,
    refresh,
    loadSnapshot,
    ensureFresh,
    startRefresher,
    getByImdb,
    getByTmdb,
    getByTvdb,
    getStats,
    QUERY_SETS,
    MIN_RECORDS,
    SNAPSHOT_PATH
};
