// Boot-time prewarm for the show read paths.
//
// The episodes route's payload build and the season route's
// catalog enumeration are the two reads whose cold cost lands on
// the first viewer after every restart: the payload fold over a
// large show's summary, and the catalog doc read behind it. The
// data behind both is baked ahead of time (segment summaries,
// catalog), so the remaining cold cost is one process's first
// read of it. Prewarm pays that read at boot, in the background,
// for the shows where it costs the most, so the first real
// viewer of those shows gets the warm path instead.
//
// Top set: the largest completed segment summaries by episode
// count (the fold's cost tracks summary size), supplemented
// from the catalog's own episode-count ranking for shows with
// no completed summary yet, capped at PREWARM_LIMIT (default
// 30). Per show it runs the episodes route's own cold path
// in-process (routes/v1's warmShowEpisodesCache: build, then
// cache, exactly the route's cache-miss branch) and then warms
// the season route's enumeration inputs: the summary read and
// the per-season catalog slice. The season route's per-episode
// segment reads need no warming: they are served from the
// persistent lookup cache, which survives restarts.
//
// Safety: started only from the listen callback, after the
// server accepts requests; fire-and-forget, so it can never
// delay or block startup. Low concurrency with a delay between
// shows, so boot does not hammer Atlas. Idempotent: warming an
// already-warm show is a cache hit. Best-effort throughout: a
// failed show is counted, never fatal, and the pass ends with a
// single summary log line. PREWARM=off skips it entirely.

const segmentSummaryRepository = require('../repositories/segment-summary.repository');
const catalogRepository = require('../repositories/catalog.repository');
const catalogService = require('./catalog');
const skipService = require('./skip-service');
const v1Router = require('../routes/v1');
const log = require('../utils/logger').server;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const DEFAULT_LIMIT = 30;
const CONCURRENCY = 2;
const DELAY_MS = 250;

async function topShowIds(limit) {
    const ids = [];
    const seen = new Set();
    const push = (imdbId) => {
        if (imdbId && !seen.has(imdbId) && ids.length < limit) {
            seen.add(imdbId);
            ids.push(imdbId);
        }
    };
    try {
        const rows = await segmentSummaryRepository.getLargestSummaries(limit);
        for (const row of rows || []) push(row && row.imdbId);
    } catch (e) {
        log.warn({ err: e.message }, 'Prewarm: largest-summaries read failed; falling back to the catalog ranking');
    }
    if (ids.length < limit) {
        try {
            const rows = await catalogRepository.getLargestShows(limit);
            for (const row of rows || []) push(row && row.imdbId);
        } catch (e) {
            log.warn({ err: e.message }, 'Prewarm: largest-shows read failed');
        }
    }
    return ids;
}

// The seasons a show's season reads can be asked for, from the
// same sources the route enumerates: the summary's episode keys
// first, the catalog metadata's keys when there is no summary.
async function seasonNumbersFor(imdbId) {
    const seasons = new Set();
    const collect = (episodes) => {
        for (const key of Object.keys(episodes || {})) {
            const s = Number(String(key).split(':')[0]);
            if (Number.isInteger(s)) seasons.add(s);
        }
    };
    const summary = await skipService.getShowSegmentSummary(imdbId);
    if (summary) {
        collect(summary.episodes);
    } else {
        const meta = await catalogService.getShowMetaByImdbId(imdbId);
        if (meta) collect(meta.episodes);
    }
    return [...seasons].sort((a, b) => a - b);
}

async function warmShow(imdbId) {
    await v1Router.warmShowEpisodesCache(imdbId);
    // Season enumeration inputs: the summary read above already
    // warmed the summary cache; warm the per-season catalog
    // slice so a cold season read never pays the full doc.
    try {
        for (const season of await seasonNumbersFor(imdbId)) {
            await catalogService.getShowSeasonByImdbId(imdbId, season);
        }
    } catch { /* season warming is best-effort per show */ }
}

async function prewarmTopShows(options = {}) {
    // The anime ID map (MAL/AniList -> IMDb translation table for
    // the read endpoints) maintains itself here too: build it if
    // it is empty or stale, and start the slow refresher that
    // keeps it current. Fire-and-forget like the rest of the
    // pass; a failed refresh only means anime IDs miss until the
    // next check.
    try {
        const animeIdMap = require('./anime-id-map');
        animeIdMap.ensureFresh().catch(() => { });
        animeIdMap.startRefresher();
    } catch { /* anime ID map warming is best-effort */ }
    // The external ID map (TMDB/TVDB -> IMDb, arm109) warms the
    // same way: build if empty or stale, then keep current on the
    // slow refresher. A failed refresh only means provider IDs
    // miss until the next check.
    try {
        const externalIdMap = require('./external-id-map');
        externalIdMap.ensureFresh().catch(() => { });
        externalIdMap.startRefresher();
    } catch { /* external ID map warming is best-effort */ }
    // The show universe (Wikidata series set behind the /show/
    // pages, arm110) warms the same way. It lives in memory
    // only, so every boot rebuilds it in the background; until
    // the first build lands, universe-only show pages answer
    // 404 while carried shows are unaffected.
    try {
        const showUniverse = require('./show-universe');
        showUniverse.ensureFresh().catch(() => { });
        showUniverse.startRefresher();
    } catch { /* show universe warming is best-effort */ }
    const limit = Math.max(1, options.limit || parseInt(process.env.PREWARM_LIMIT, 10) || DEFAULT_LIMIT);
    const concurrency = Math.max(1, options.concurrency || CONCURRENCY);
    const delayMs = options.delayMs !== undefined ? options.delayMs : DELAY_MS;
    const startedAt = Date.now();
    let warmed = 0;
    let failed = 0;
    try {
        const ids = await topShowIds(limit);
        const queue = [...ids];
        const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
            for (;;) {
                const imdbId = queue.shift();
                if (!imdbId) return;
                try {
                    await warmShow(imdbId);
                    warmed++;
                } catch {
                    failed++;
                }
                if (delayMs) await sleep(delayMs);
            }
        });
        await Promise.all(workers);
    } catch (e) {
        log.warn({ err: e.message }, 'Prewarm pass failed');
    }
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    log.info({ shows: warmed, failed, seconds: Number(seconds) }, `Prewarm complete: ${warmed} shows warmed, ${failed} failed, in ${seconds}s`);
    return { warmed, failed };
}

module.exports = { prewarmTopShows, topShowIds };
