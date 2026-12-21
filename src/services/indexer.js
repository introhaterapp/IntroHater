const catalogService = require('./catalog');
const skipService = require('./skip-service');
const { ANIME_TS, MEDIA_LOOKUP, DUMP_IMPORT } = require('../config/constants');
const cacheRepository = require('../repositories/cache.repository');
const skipRepository = require('../repositories/skip.repository');
const axios = require('axios');
const log = require('../utils/logger').indexer;

// ---------- DumpImport dump import helpers ----------
// The catalog dump publisher releases its full database as a daily JSON dump
// (ODbL 1.0 plus a service-provider reciprocity term). The dump is
// ~40MB, too big to JSON.parse whole on a small instance, so segments
// are extracted from the download stream one object at a time and
// memory stays flat.

const DUMP_LABELS = {
    intro: 'Intro',
    outro: 'Outro',
    recap: 'Recap',
    preview: 'Preview'
};

// Maps one raw DumpImport dump segment to an IntroHater segment, or
// reports why it cannot be imported. Pure, unit-tested.
function mapDumpSegment(seg) {
    if (!seg || typeof seg !== 'object') return { ok: false, reason: 'bad-record' };
    if (seg.status !== 'approved') return { ok: false, reason: 'unapproved' };
    if (seg.media_type !== 'series') return { ok: false, reason: 'not-series' };
    const label = DUMP_LABELS[seg.segment_type];
    if (!label) return { ok: false, reason: 'unknown-type' };
    if (!/^tt\d+$/.test(seg.imdb_id || '')) return { ok: false, reason: 'bad-id' };
    if (seg.season == null || seg.episode == null) return { ok: false, reason: 'bad-episode' };
    const season = Number(seg.season);
    const episode = Number(seg.episode);
    if (!Number.isInteger(season) || !Number.isInteger(episode) || season < 0 || episode < 0) {
        return { ok: false, reason: 'bad-episode' };
    }
    if (seg.start_ms == null) return { ok: false, reason: 'bad-times' };
    // A null end means "through the end of the file". Our segment model
    // needs a real end time, so these are skipped and counted, never
    // given an invented end (same rule as the MediaLookup importer).
    if (seg.end_ms == null) return { ok: false, reason: 'null-end' };
    const start = Math.round(seg.start_ms / 1000);
    const end = Math.round(seg.end_ms / 1000);
    if (!(end > start)) return { ok: false, reason: 'bad-times' };
    return {
        ok: true,
        fullId: `${seg.imdb_id}:${season}:${episode}`,
        start,
        end,
        label,
        updatedAt: seg.updated_at || null
    };
}

// Mirrors the duplicate rule inside addSkipSegment (both start AND
// end within one second), so the importer can pre-filter a whole
// episode with one getSegments() call instead of a database hit per
// segment.
function isDuplicateSegment(existing, start, end) {
    return (existing || []).some(x => Math.abs(x.start - start) < 1.0 && Math.abs(x.end - end) < 1.0);
}

// Incremental extractor for the objects inside the dump's top-level
// "segments" array. Feed it decoded text chunks; it invokes onObject
// with each parsed segment object and tolerates chunk boundaries
// anywhere, including inside strings. Objects whose JSON fails to
// parse are counted, never thrown. Each character is scanned exactly
// once, so parser state stays consistent across feeds.
// Read just the head of the DumpImport dump and extract its generated_at
// without downloading the whole file. Streams at most ~64 KB, then
// destroys the stream. Resolves to the generated_at string, or null
// when it cannot be determined from the head (caller then falls back
// to the full download). httpGet is injectable for tests.
// Resolve the current DumpImport dump download URL from the project's
// GitHub releases: the daily dump is published there as a release
// asset, while the direct endpoint has proven
// unreliable (it returned 404 on Dec 17, 2026 while the release was
// live). Returns null on any failure so callers can fall back to
// DUMP_IMPORT.DUMP_URL.
async function resolveDumpUrl(httpGet) {
    const get = httpGet || ((u, opts) => axios.get(u, opts));
    try {
        const res = await get(DUMP_IMPORT.RELEASES_API_URL, {
            timeout: 30000,
            headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'IntroHater' }
        });
        const assets = (res.data && res.data.assets) || [];
        const asset = assets.find(a => a && a.name === DUMP_IMPORT.DUMP_ASSET_NAME);
        return asset ? asset.browser_download_url : null;
    } catch {
        return null;
    }
}

async function fetchDumpGeneratedAt(url, httpGet) {
    const get = httpGet || ((u, opts) => axios.get(u, opts));
    const res = await get(url, { responseType: 'stream', timeout: 30000 });
    return await new Promise((resolve) => {
        const { StringDecoder } = require('string_decoder');
        const decoder = new StringDecoder('utf8');
        let head = '';
        let settled = false;
        const finish = (value) => {
            if (settled) return;
            settled = true;
            if (res.data && typeof res.data.destroy === 'function') res.data.destroy();
            resolve(value);
        };
        res.data.on('data', (chunk) => {
            head += decoder.write(chunk);
            const match = head.match(/"generated_at"\s*:\s*"([^"]+)"/);
            if (match) finish(match[1]);
            else if (head.length > 65536) finish(null);
        });
        res.data.on('end', () => {
            const match = head.match(/"generated_at"\s*:\s*"([^"]+)"/);
            finish(match ? match[1] : null);
        });
        res.data.on('error', () => finish(null));
    });
}

function createDumpObjectParser(onObject) {
    let buffer = '';
    let pos = 0;
    let inSegments = false;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let objectStart = -1;
    const parser = {
        parseErrors: 0,
        generatedAt: null,
        feed(text) {
            buffer += text;
            if (!inSegments) {
                const marker = buffer.indexOf('"segments"');
                if (marker === -1) {
                    if (buffer.length > 64) buffer = buffer.slice(-64);
                    return;
                }
                const genMatch = buffer.slice(0, marker).match(/"generated_at"\s*:\s*"([^"]+)"/);
                if (genMatch) parser.generatedAt = genMatch[1];
                const arrayStart = buffer.indexOf('[', marker);
                if (arrayStart === -1) return;
                buffer = buffer.slice(arrayStart + 1);
                pos = 0;
                inSegments = true;
            }
            for (; pos < buffer.length; pos++) {
                const ch = buffer[pos];
                if (inString) {
                    if (escaped) escaped = false;
                    else if (ch === '\\') escaped = true;
                    else if (ch === '"') inString = false;
                    continue;
                }
                if (ch === '"') { inString = true; continue; }
                if (ch === '{') {
                    if (depth === 0) objectStart = pos;
                    depth++;
                } else if (ch === '}') {
                    if (depth > 0) {
                        depth--;
                        if (depth === 0 && objectStart !== -1) {
                            try { onObject(JSON.parse(buffer.slice(objectStart, pos + 1))); }
                            catch { parser.parseErrors++; }
                            objectStart = -1;
                        }
                    }
                }
            }
            if (objectStart === -1) {
                buffer = '';
                pos = 0;
            } else {
                buffer = buffer.slice(objectStart);
                pos = buffer.length;
                objectStart = 0;
            }
        }
    };
    return parser;
}

class IndexerService {
    constructor() {
        this.isRunning = false;
        this.interval = 12 * 60 * 60 * 1000;
        this.STATE_KEY = 'indexer:state';
    }

    start() {

        this.runIndex();


        this.timer = setInterval(() => this.runIndex(), this.interval);
        if (this.timer.unref) this.timer.unref();
    }

    async loadState() {
        const state = await cacheRepository.getCache(this.STATE_KEY);
        return state || { page: 0, offset: 0, lastRun: null };
    }

    async saveState(state) {
        try {
            await cacheRepository.setCache(this.STATE_KEY, state);
        } catch (e) {
            log.error({ err: e.message }, 'Failed to save state');
        }
    }

    async runIndex() {
        if (this.isRunning) {
            log.info('Already running, skipping cycle');
            return;
        }

        this.isRunning = true;


        const state = await this.loadState();
        log.info({ page: state.page }, 'Starting catalog indexing cycle');

        try {
            await this.indexAnimeCatalog(state);
            await this.indexIntroLookupCatalog();
            await this.indexMediaLookupCatalog();
            await this.indexDumpCatalog();
        } catch (e) {
            log.error({ err: e.message }, 'Cycle failed');
        } finally {
            this.isRunning = false;
            log.info('Indexing cycle complete');
        }
    }

    async indexAnimeCatalog(initialState) {
        // B-3: env only; skip this source gracefully when not configured.
        const ANIME_TS_CLIENT_ID = ANIME_TS.CLIENT_ID;
        if (!ANIME_TS_CLIENT_ID) {
            log.warn('ANIME_TS_CLIENT_ID not set — skipping AnimeTS catalog indexing');
            return;
        }
        const BATCH_SIZE = 50;
        const MAX_PAGES = 100;

        let offset = initialState.offset || 0;
        let page = initialState.page || 0;
        let running = true;

        while (running && page < MAX_PAGES) {
            try {

                const query = `
                    query ($search: String!, $offset: Int, $limit: Int) {
                        searchShows(search: $search, offset: $offset, limit: $limit) {
                            id
                            name
                            externalLinks {
                                service
                                url
                            }
                        }
                    }
                `;

                const res = await axios.post('https://api.anime-skip.com/graphql', {
                    query,
                    variables: { search: " ", offset, limit: BATCH_SIZE }
                }, { headers: { 'X-Client-ID': ANIME_TS_CLIENT_ID } });

                const shows = res.data?.data?.searchShows || [];

                if (shows.length === 0) {
                    log.info('No more shows found (empty result). Resetting indexer loop.');
                    await this.saveState({ page: 0, offset: 0, lastRun: new Date().toISOString() });
                    running = false;
                    break;
                }

                log.info({ page: page + 1, offset, showCount: shows.length }, 'Processing page');

                for (const show of shows) {
                    let imdbId = null;

                    if (show.externalLinks) {
                        const imdbLink = show.externalLinks.find(e => e.service === 'IMDB' || (e.url && e.url.includes('imdb.com/title/')));
                        if (imdbLink && imdbLink.url) {

                            const match = imdbLink.url.match(/(tt\d+)/);
                            if (match) imdbId = match[1];
                        }
                    }


                    if (!imdbId && show.name) {
                        try {
                            const searchUrl = `https://v3-cinemeta.strem.io/catalog/series/top/search=${encodeURIComponent(show.name)}.json`;
                            const searchRes = await axios.get(searchUrl);
                            if (searchRes.data?.metas?.length > 0) {
                                imdbId = searchRes.data.metas[0].id;
                            }
                        } catch { }
                    }


                    if (imdbId) {
                        await catalogService.registerShow(imdbId);


                        try {
                            const epQuery = `
                                query ($showId: ID!) {
                                    findEpisodesByShowId(showId: $showId) {
                                        number
                                        season
                                        timestamps {
                                            at
                                            type {
                                                name
                                            }
                                        }
                                    }
                                }
                            `;
                            const epRes = await axios.post('https://api.anime-skip.com/graphql', {
                                query: epQuery,
                                variables: { showId: show.id }
                            }, { headers: { 'X-Client-ID': ANIME_TS_CLIENT_ID } });


                            const episodes = epRes.data?.data?.findEpisodesByShowId || [];
                            let importedCount = 0;

                            for (const ep of episodes) {
                                const timestamps = ep.timestamps || [];
                                const intro = timestamps.find(t => t.type.name.toLowerCase().includes('opening') || t.type.name.toLowerCase().includes('intro'));

                                if (intro) {
                                    const currentIndex = timestamps.indexOf(intro);
                                    const next = timestamps[currentIndex + 1];
                                    const start = intro.at;
                                    const end = next ? next.at : start + 90;



                                    const season = parseInt(ep.season) || 1;
                                    const epNum = parseInt(ep.number) || 0;
                                    const fullId = `${imdbId}:${season}:${epNum}`;


                                    await skipService.addSkipSegment(fullId, start, end, 'Intro', 'auto-import', false);

                                    importedCount++;
                                }
                            }

                            if (importedCount > 0) {
                                log.info({ count: importedCount, show: show.name, imdbId }, 'Imported segments');
                            }

                        } catch (err) {
                            log.error({ show: show.name, err: err.message }, 'Failed to fetch segments');
                        }

                    }


                    await new Promise(r => setTimeout(r, 200));
                }

                offset += BATCH_SIZE;
                page++;


                await this.saveState({ page, offset, lastRun: new Date().toISOString() });


                await new Promise(r => setTimeout(r, 1000));

            } catch (e) {
                log.error({ page, err: e.message }, 'Error on page');

                await this.saveState({ page, offset, error: e.message, lastRun: new Date().toISOString() });
                running = false;
            }
        }
    }


    async indexIntroLookupCatalog() {
        log.info('Starting IntroLookup external catalog scrape...');

        const INTRO_LOOKUP_STATE_KEY = 'indexer:introdb_state';
        const MAX_SHOWS_PER_RUN = 50;


        let state = await cacheRepository.getCache(INTRO_LOOKUP_STATE_KEY) || {
            showIndex: 0,
            checkedShows: [],
            lastRun: null,

            stats: {
                totalSegmentsImported: 0,
                totalEpisodesChecked: 0,
                showsWithData: 0,
                lastCycleSegments: 0,
                startedAt: new Date().toISOString()
            }
        };


        if (!state.stats) {
            state.stats = {
                totalSegmentsImported: 0,
                totalEpisodesChecked: 0,
                showsWithData: 0,
                lastCycleSegments: 0,
                startedAt: new Date().toISOString()
            };
        }


        state.stats.lastCycleSegments = 0;

        try {


            const catalogs = [

                'https://v3-cinemeta.strem.io/catalog/series/top.json',
                'https://v3-cinemeta.strem.io/catalog/series/year.json',

                'https://v3-cinemeta.strem.io/catalog/series/top/genre=Drama.json',
                'https://v3-cinemeta.strem.io/catalog/series/top/genre=Comedy.json',
                'https://v3-cinemeta.strem.io/catalog/series/top/genre=Action.json',
                'https://v3-cinemeta.strem.io/catalog/series/top/genre=Thriller.json',
                'https://v3-cinemeta.strem.io/catalog/series/top/genre=Sci-Fi.json',
                'https://v3-cinemeta.strem.io/catalog/series/top/genre=Crime.json',
                'https://v3-cinemeta.strem.io/catalog/series/top/genre=Horror.json',
                'https://v3-cinemeta.strem.io/catalog/series/top/genre=Animation.json',
                'https://v3-cinemeta.strem.io/catalog/series/top/genre=Fantasy.json',
                'https://v3-cinemeta.strem.io/catalog/series/top/genre=Mystery.json',

                'https://v3-cinemeta.strem.io/catalog/series/imdbRating.json'
            ];

            let allShows = [];

            for (const catalogUrl of catalogs) {

                for (let skip = 0; skip < 500; skip += 100) {
                    try {
                        const paginatedUrl = catalogUrl.replace('.json', `/skip=${skip}.json`);
                        const res = await axios.get(paginatedUrl, { timeout: 10000 });
                        const metas = res.data?.metas || [];

                        if (metas.length === 0) break;

                        for (const meta of metas) {
                            if (meta.id && meta.id.startsWith('tt') && !allShows.includes(meta.id)) {
                                allShows.push(meta.id);
                            }
                        }


                        await new Promise(r => setTimeout(r, 100));
                    } catch (e) {

                        if (skip === 0) {
                            log.warn({ catalog: catalogUrl, err: e.message }, 'Failed to fetch catalog');
                        }
                        break;
                    }
                }
            }

            log.info({ totalShows: allShows.length, alreadyChecked: state.checkedShows.length }, 'Found shows to check against IntroLookup');


            const uncheckedShows = allShows.filter(id => !state.checkedShows.includes(id));

            if (uncheckedShows.length === 0) {
                log.info('All known shows have been checked. Resetting state for next cycle.');
                await cacheRepository.setCache(INTRO_LOOKUP_STATE_KEY, {
                    showIndex: 0,
                    checkedShows: [],
                    lastRun: new Date().toISOString()
                });
                return;
            }


            const showsToProcess = uncheckedShows.slice(0, MAX_SHOWS_PER_RUN);
            let totalFound = 0;

            for (const imdbId of showsToProcess) {
                try {
                    log.debug({ imdbId }, 'Checking show against IntroLookup');


                    let showMeta = null;
                    try {
                        const metaRes = await axios.get(`https://v3-cinemeta.strem.io/meta/series/${imdbId}.json`, { timeout: 10000 });
                        showMeta = metaRes.data?.meta;
                    } catch (e) {
                        log.warn({ imdbId, err: e.message }, 'Failed to fetch show metadata');
                    }


                    let episodesToCheck = [];

                    if (showMeta && showMeta.videos && showMeta.videos.length > 0) {

                        for (const video of showMeta.videos) {
                            if (video.season && video.episode) {
                                episodesToCheck.push({ s: video.season, e: video.episode });
                            }
                        }
                    } else {

                        for (let s = 1; s <= 5; s++) {
                            for (let e = 1; e <= 20; e++) {
                                episodesToCheck.push({ s, e });
                            }
                        }
                    }


                    let foundForShow = 0;
                    let consecutiveMisses = 0;
                    let episodesCheckedForShow = 0;

                    for (const ep of episodesToCheck) {
                        try {
                            const sNum = parseInt(ep.s) || 1;
                            const epNum = parseInt(ep.e) || 0;
                            const fullId = `${imdbId}:${sNum}:${epNum}`;
                            const result = await skipService.getSkipSegment(fullId);
                            episodesCheckedForShow++;

                            if (result && result.source === 'introdb') {
                                foundForShow++;
                                totalFound++;
                                state.stats.totalSegmentsImported++;
                                state.stats.lastCycleSegments++;
                                consecutiveMisses = 0;
                                log.debug({ fullId, start: result.start, end: result.end }, 'Found IntroLookup segment');
                            } else {
                                consecutiveMisses++;
                            }


                            if (consecutiveMisses >= 5) {

                                break;
                            }


                            await new Promise(r => setTimeout(r, 200));

                        } catch (epErr) {
                            log.error({ imdbId, season: ep.s, episode: ep.e, err: epErr.message }, 'Episode check failed');
                        }
                    }


                    state.stats.totalEpisodesChecked += episodesCheckedForShow;

                    if (foundForShow > 0) {
                        log.info({ imdbId, count: foundForShow }, 'Imported IntroLookup segments for show');
                        state.stats.showsWithData++;

                        await catalogService.registerShow(imdbId);
                    }


                    state.checkedShows.push(imdbId);

                } catch (showErr) {
                    log.error({ imdbId, err: showErr.message }, 'Show processing failed');

                    state.checkedShows.push(imdbId);
                }


                await cacheRepository.setCache(INTRO_LOOKUP_STATE_KEY, {
                    ...state,
                    lastRun: new Date().toISOString()
                });


                await new Promise(r => setTimeout(r, 500));
            }

            log.info({ processedShows: showsToProcess.length, totalFound }, 'IntroLookup batch complete');

        } catch (e) {
            log.error({ err: e.message }, 'IntroLookup catalog scrape failed');
        }

        log.info('IntroLookup indexing complete');
    }


    // Bulk catalog sync from the media lookup service. Mirrors
    // indexIntroLookupCatalog(), with three differences that matter:
    // 1. It calls the MediaLookup fetch directly per episode instead of
    //    getSkipSegment(), so it imports every segment type, not just
    //    the first Intro another source already answered.
    // 2. Episodes that already carry a lookup-sourced segment are skipped
    //    without spending a lookup.
    // 3. MediaLookup has no bulk dump, so this is per-episode lookups
    //    only. Anonymous budget is 5,000/day per IP, so without an API
    //    key the run stops at 4,500 lookups to stay under it. With a
    //    key the budget is 100,000/day and pacing (about 6-7 req/s) is
    //    the only limit applied here.
    async indexMediaLookupCatalog() {
        log.info('Starting MediaLookup external catalog scrape...');

        const MEDIA_LOOKUP_STATE_KEY = 'indexer:theintrodb_state';
        const MAX_SHOWS_PER_RUN = 1000;
        const ANONYMOUS_DAILY_BUDGET = 4500;

        const freshStats = () => ({
            totalSegmentsImported: 0,
            totalEpisodesChecked: 0,
            totalLookups: 0,
            showsWithData: 0,
            lastCycleSegments: 0,
            skippedNullEnd: 0,
            mismatches: 0,
            startedAt: new Date().toISOString()
        });

        let state = await cacheRepository.getCache(MEDIA_LOOKUP_STATE_KEY) || {
            showIndex: 0,
            checkedShows: [],
            lastRun: null,
            stats: freshStats()
        };

        if (!state.stats) state.stats = freshStats();
        if (state.stats.skippedNullEnd == null) state.stats.skippedNullEnd = 0;
        if (state.stats.mismatches == null) state.stats.mismatches = 0;
        if (state.stats.totalLookups == null) state.stats.totalLookups = 0;

        state.stats.lastCycleSegments = 0;
        let lookupsThisRun = 0;
        let budgetExhausted = false;
        const hasApiKey = !!MEDIA_LOOKUP.API_KEY;

        try {
            const catalogs = [
                'https://v3-cinemeta.strem.io/catalog/series/top.json',
                'https://v3-cinemeta.strem.io/catalog/series/year.json',
                'https://v3-cinemeta.strem.io/catalog/series/top/genre=Drama.json',
                'https://v3-cinemeta.strem.io/catalog/series/top/genre=Comedy.json',
                'https://v3-cinemeta.strem.io/catalog/series/top/genre=Action.json',
                'https://v3-cinemeta.strem.io/catalog/series/top/genre=Thriller.json',
                'https://v3-cinemeta.strem.io/catalog/series/top/genre=Sci-Fi.json',
                'https://v3-cinemeta.strem.io/catalog/series/top/genre=Crime.json',
                'https://v3-cinemeta.strem.io/catalog/series/top/genre=Horror.json',
                'https://v3-cinemeta.strem.io/catalog/series/top/genre=Animation.json',
                'https://v3-cinemeta.strem.io/catalog/series/top/genre=Fantasy.json',
                'https://v3-cinemeta.strem.io/catalog/series/top/genre=Mystery.json',
                'https://v3-cinemeta.strem.io/catalog/series/imdbRating.json'
            ];

            let allShows = [];

            for (const catalogUrl of catalogs) {
                for (let skip = 0; skip < 500; skip += 100) {
                    try {
                        const paginatedUrl = catalogUrl.replace('.json', `/skip=${skip}.json`);
                        const res = await axios.get(paginatedUrl, { timeout: 10000 });
                        const metas = res.data?.metas || [];

                        if (metas.length === 0) break;

                        for (const meta of metas) {
                            if (meta.id && meta.id.startsWith('tt') && !allShows.includes(meta.id)) {
                                allShows.push(meta.id);
                            }
                        }

                        await new Promise(r => setTimeout(r, 100));
                    } catch (e) {
                        if (skip === 0) {
                            log.warn({ catalog: catalogUrl, err: e.message }, 'Failed to fetch catalog');
                        }
                        break;
                    }
                }
            }

            // Widen the universe: every series already in our own DB (from
            // IntroLookup, AnimeTS, AnimeTS and community imports) is also a
            // candidate for MediaLookup checks. These are shows proven to
            // have skip data somewhere, and there are several times more
            // of them than the Cinemeta catalog lists carry.
            try {
                const localSeries = await skipRepository.aggregate([
                    { $match: { seriesId: /^tt\d+$/ } },
                    { $group: { _id: '$seriesId' } }
                ]);
                let addedFromLocal = 0;
                for (const row of localSeries) {
                    if (row._id && !allShows.includes(row._id)) {
                        allShows.push(row._id);
                        addedFromLocal++;
                    }
                }
                log.info({ addedFromLocal, totalShows: allShows.length }, 'Merged local DB series into MediaLookup check list');
            } catch (e) {
                log.warn({ err: e.message }, 'Failed to merge local DB series into MediaLookup check list');
            }

            log.info({ totalShows: allShows.length, alreadyChecked: state.checkedShows.length }, 'Found shows to check against MediaLookup');

            const uncheckedShows = allShows.filter(id => !state.checkedShows.includes(id));

            if (uncheckedShows.length === 0) {
                log.info('All known shows have been checked against MediaLookup. Resetting state for next cycle.');
                await cacheRepository.setCache(MEDIA_LOOKUP_STATE_KEY, {
                    showIndex: 0,
                    checkedShows: [],
                    lastRun: new Date().toISOString()
                });
                return;
            }

            const showsToProcess = uncheckedShows.slice(0, MAX_SHOWS_PER_RUN);
            let totalFound = 0;

            for (const imdbId of showsToProcess) {
                if (budgetExhausted) break;
                try {
                    log.debug({ imdbId }, 'Checking show against MediaLookup');

                    let showMeta = null;
                    try {
                        const metaRes = await axios.get(`https://v3-cinemeta.strem.io/meta/series/${imdbId}.json`, { timeout: 10000 });
                        showMeta = metaRes.data?.meta;
                    } catch (e) {
                        log.warn({ imdbId, err: e.message }, 'Failed to fetch show metadata');
                    }

                    let episodesToCheck = [];

                    if (showMeta && showMeta.videos && showMeta.videos.length > 0) {
                        for (const video of showMeta.videos) {
                            if (video.season && video.episode) {
                                episodesToCheck.push({ s: video.season, e: video.episode });
                            }
                        }
                    } else {
                        for (let s = 1; s <= 5; s++) {
                            for (let e = 1; e <= 20; e++) {
                                episodesToCheck.push({ s, e });
                            }
                        }
                    }

                    let foundForShow = 0;
                    let consecutiveMisses = 0;
                    let episodesCheckedForShow = 0;

                    // Blitz mode: 5 parallel episode workers per show, with a
                    // shared rate gate keeping fetch starts at about 11/s,
                    // just under the API key limit of 120 requests per 10s.
                    let epIndex = 0;
                    let rateGateNext = 0;
                    const waitForRateSlot = async () => {
                        const now = Date.now();
                        const slot = Math.max(now, rateGateNext);
                        rateGateNext = slot + 90;
                        const wait = slot - now;
                        if (wait > 0) await new Promise(r => setTimeout(r, wait));
                    };
                    const episodeWorker = async () => {
                        while (epIndex < episodesToCheck.length) {
                            if (budgetExhausted) return;
                            if (consecutiveMisses >= 5) return;
                            const ep = episodesToCheck[epIndex++];
                            if (!hasApiKey && lookupsThisRun >= ANONYMOUS_DAILY_BUDGET) {
                                budgetExhausted = true;
                                log.warn({ lookupsThisRun }, "MediaLookup anonymous daily budget reached, stopping run");
                                return;
                            }
                            try {
                                const sNum = parseInt(ep.s) || 1;
                                const epNum = parseInt(ep.e) || 0;
                                const fullId = imdbId + ":" + sNum + ":" + epNum;

                                const existing = await skipService.getSegments(fullId);
                                episodesCheckedForShow++;
                                if (existing && existing.some(s => s.source === "theintrodb")) {
                                    consecutiveMisses = 0;
                                    continue;
                                }

                                await waitForRateSlot();
                                lookupsThisRun++;
                                state.stats.totalLookups++;
                                const result = await skipService.fetchMediaLookupDetailed(imdbId, sNum, epNum);
                                state.stats.skippedNullEnd += result.skippedNullEnd || 0;
                                if (result.mismatch) state.stats.mismatches++;

                                if (result.segments && result.segments.length > 0) {
                                    let importedForEpisode = 0;
                                    for (const seg of result.segments) {
                                        const saved = await skipService.addSkipSegment(fullId, seg.start, seg.end, seg.label, "theintrodb", false);
                                        if (saved) importedForEpisode++;
                                    }
                                    if (importedForEpisode > 0) {
                                        foundForShow += importedForEpisode;
                                        totalFound += importedForEpisode;
                                        state.stats.totalSegmentsImported += importedForEpisode;
                                        state.stats.lastCycleSegments += importedForEpisode;
                                        consecutiveMisses = 0;
                                    } else {
                                        consecutiveMisses++;
                                    }
                                } else {
                                    consecutiveMisses++;
                                }
                            } catch (epErr) {
                                log.error({ imdbId, season: ep.s, episode: ep.e, err: epErr.message }, "MediaLookup episode check failed");
                            }
                        }
                    };
                    await Promise.all(Array.from({ length: 5 }, () => episodeWorker()));

                    state.stats.totalEpisodesChecked += episodesCheckedForShow;

                    if (foundForShow > 0) {
                        log.info({ imdbId, count: foundForShow }, 'Imported MediaLookup segments for show');
                        state.stats.showsWithData++;
                        await catalogService.registerShow(imdbId);
                    }

                    if (!budgetExhausted) state.checkedShows.push(imdbId);
                } catch (showErr) {
                    log.error({ imdbId, err: showErr.message }, 'Show processing failed');
                    state.checkedShows.push(imdbId);
                }

                await cacheRepository.setCache(MEDIA_LOOKUP_STATE_KEY, {
                    ...state,
                    lastRun: new Date().toISOString()
                });

                await new Promise(r => setTimeout(r, 150));
            }

            log.info({ processedShows: showsToProcess.length, totalFound, lookupsThisRun, budgetExhausted }, 'MediaLookup batch complete');
        } catch (e) {
            log.error({ err: e.message }, 'MediaLookup catalog scrape failed');
        }

        log.info('MediaLookup indexing complete');
    }


    // Bulk import from DumpImport's daily public dump. Unlike MediaLookup
    // (per-episode API lookups), DumpImport publishes the whole database
    // as one ~40MB JSON file, so this downloads and stream-parses it,
    // groups segments by episode, and saves the ones we do not
    // already have. The first pass is resumable (an episode cursor in
    // state, rewound slightly on every save so a crash never strands
    // episodes) and capped per run; once a dump has been fully
    // processed, later runs switch to delta mode and only touch
    // episodes containing a segment updated since the previous dump.
    // Imported segments carry an internal source tag like the other
    // indexers use; the tag is internal-only and never exposed publicly.
    // Gated by
    // DUMP_IMPORT_ENABLED (default off): turning the import on is a
    // deliberate decision, never a deploy side effect.
    async indexDumpCatalog() {
        if (!DUMP_IMPORT.ENABLED) {
            log.info('DumpImport import disabled (DUMP_IMPORT_ENABLED is not true), skipping');
            return;
        }
        if (this.dumpImportRunning) {
            log.info('DumpImport import already running, skipping');
            return;
        }
        this.dumpImportRunning = true;
        try {
            await this.runDumpImport();
        } finally {
            this.dumpImportRunning = false;
        }
    }

    async runDumpImport() {
        log.info('Starting DumpImport dump import...');

        const DUMP_IMPORT_STATE_KEY = 'indexer:skipdb_state';
        const MAX_EPISODES_PER_RUN = 20000;

        const freshStats = () => ({
            totalSegmentsImported: 0,
            totalEpisodesProcessed: 0,
            totalSegmentsSeen: 0,
            skippedUnapproved: 0,
            skippedNotSeries: 0,
            skippedNullEnd: 0,
            skippedBadRecord: 0,
            skippedDuplicates: 0,
            parseErrors: 0,
            lastCycleSegments: 0,
            startedAt: new Date().toISOString()
        });

        let state = await cacheRepository.getCache(DUMP_IMPORT_STATE_KEY) || {
            importDumpAt: null,
            episodeIndex: 0,
            watermark: null,
            lastRun: null,
            stats: freshStats()
        };
        if (!state.stats) state.stats = freshStats();
        state.stats.lastCycleSegments = 0;

        // Prefer the dump's GitHub release asset; the API redirect
        // endpoint is only a fallback.
        const dumpUrl = (await resolveDumpUrl()) || DUMP_IMPORT.DUMP_URL;

        // Cheap freshness pre-check: once a full pass has completed
        // (watermark set), read only the head of the dump and compare
        // its generated_at against the dump we last consumed. When
        // DumpImport has not regenerated it, skip the ~40 MB download
        // entirely. Any doubt falls through to the full download.
        if (state.watermark && state.importDumpAt) {
            try {
                const headAt = await fetchDumpGeneratedAt(dumpUrl);
                if (headAt && headAt === state.importDumpAt) {
                    log.info({ dumpAt: headAt }, 'DumpImport dump unchanged since last import, skipping download');
                    state.lastRun = new Date().toISOString();
                    await cacheRepository.setCache(DUMP_IMPORT_STATE_KEY, state);
                    return;
                }
            } catch (e) {
                log.warn({ err: e.message }, 'DumpImport dump head check failed, falling back to full download');
            }
        }

        // Download and stream-parse the dump, grouping by episode.
        const byEpisode = new Map();
        let generatedAt = null;
        try {
            const res = await axios.get(dumpUrl, { responseType: 'stream', timeout: 120000 });
            const { StringDecoder } = require('string_decoder');
            const decoder = new StringDecoder('utf8');
            const parser = createDumpObjectParser((raw) => {
                state.stats.totalSegmentsSeen++;
                const mapped = mapDumpSegment(raw);
                if (!mapped.ok) {
                    if (mapped.reason === 'unapproved') state.stats.skippedUnapproved++;
                    else if (mapped.reason === 'not-series') state.stats.skippedNotSeries++;
                    else if (mapped.reason === 'null-end') state.stats.skippedNullEnd++;
                    else state.stats.skippedBadRecord++;
                    return;
                }
                if (!byEpisode.has(mapped.fullId)) byEpisode.set(mapped.fullId, []);
                byEpisode.get(mapped.fullId).push(mapped);
            });
            for await (const chunk of res.data) {
                parser.feed(decoder.write(chunk));
            }
            parser.feed(decoder.end());
            state.stats.parseErrors += parser.parseErrors;
            generatedAt = parser.generatedAt;
        } catch (e) {
            log.error({ err: e.message }, 'DumpImport dump download/parse failed');
            return;
        }
        if (!generatedAt) {
            log.error('DumpImport dump carried no generated_at, aborting import');
            return;
        }

        // Decide the work list: a resumable full pass, or delta mode
        // once a full pass has completed (watermark set).
        let episodeIds = [...byEpisode.keys()].sort();
        const deltaMode = !!state.watermark;
        if (deltaMode) {
            episodeIds = episodeIds.filter(id =>
                byEpisode.get(id).some(x => x.updatedAt && x.updatedAt > state.watermark));
            state.importDumpAt = generatedAt;
            state.episodeIndex = 0;
        } else if (state.importDumpAt !== generatedAt) {
            // A new dump arrived mid-pass: restart the pass against
            // it. Re-processing is safe, the duplicate rule makes it
            // a no-op for episodes already imported.
            state.importDumpAt = generatedAt;
            state.episodeIndex = 0;
        }

        const startIndex = deltaMode ? 0 : (state.episodeIndex || 0);
        const workList = episodeIds.slice(startIndex, startIndex + MAX_EPISODES_PER_RUN);
        log.info({ dumpAt: generatedAt, deltaMode, totalEpisodes: episodeIds.length, startIndex, thisRun: workList.length }, 'DumpImport import work list ready');

        let cursor = 0;
        let completedCount = 0;
        let sinceSave = 0;
        const saveProgress = async (final) => {
            if (!deltaMode) {
                state.episodeIndex = final
                    ? startIndex + completedCount
                    : Math.max(0, startIndex + completedCount - 10);
            }
            state.lastRun = new Date().toISOString();
            await cacheRepository.setCache(DUMP_IMPORT_STATE_KEY, state);
        };
        const episodeWorker = async () => {
            while (cursor < workList.length) {
                const fullId = workList[cursor++];
                try {
                    const candidates = byEpisode.get(fullId) || [];
                    const existing = await skipService.getSegments(fullId);
                    const known = [...(existing || [])];
                    let imported = 0;
                    for (const cand of candidates) {
                        if (isDuplicateSegment(known, cand.start, cand.end)) {
                            state.stats.skippedDuplicates++;
                            continue;
                        }
                        const saved = await skipService.addSkipSegment(fullId, cand.start, cand.end, cand.label, 'skipdb', false);
                        if (saved) {
                            imported++;
                            known.push({ start: cand.start, end: cand.end });
                            state.stats.totalSegmentsImported++;
                            state.stats.lastCycleSegments++;
                        } else {
                            state.stats.skippedDuplicates++;
                        }
                    }
                    state.stats.totalEpisodesProcessed++;
                    if (imported > 0) log.debug({ fullId, imported }, 'Imported DumpImport segments for episode');
                } catch (epErr) {
                    log.error({ fullId, err: epErr.message }, 'DumpImport episode import failed');
                }
                completedCount++;
                sinceSave++;
                if (sinceSave >= 100) {
                    sinceSave = 0;
                    await saveProgress(false);
                }
                await new Promise(r => setTimeout(r, 20));
            }
        };
        await Promise.all(Array.from({ length: 4 }, () => episodeWorker()));

        const reachedEnd = deltaMode || (startIndex + completedCount >= episodeIds.length);
        if (reachedEnd) {
            state.watermark = generatedAt;
            state.episodeIndex = 0;
            state.importDumpAt = generatedAt;
        }
        await saveProgress(true);
        log.info({ processed: completedCount, importedThisRun: state.stats.lastCycleSegments, reachedEnd, watermark: state.watermark }, 'DumpImport import run complete');
    }


    async getDumpImportState() {
        const DUMP_IMPORT_STATE_KEY = 'indexer:skipdb_state';
        const state = await cacheRepository.getCache(DUMP_IMPORT_STATE_KEY) || {
            importDumpAt: null,
            episodeIndex: 0,
            watermark: null,
            lastRun: null,
            stats: null
        };
        return {
            importDumpAt: state.importDumpAt,
            episodeIndex: state.episodeIndex || 0,
            watermark: state.watermark || null,
            lastRun: state.lastRun,
            isRunning: !!this.dumpImportRunning,
            stats: state.stats || {
                totalSegmentsImported: 0,
                totalEpisodesProcessed: 0,
                totalSegmentsSeen: 0,
                skippedUnapproved: 0,
                skippedNotSeries: 0,
                skippedNullEnd: 0,
                skippedBadRecord: 0,
                skippedDuplicates: 0,
                parseErrors: 0,
                lastCycleSegments: 0,
                startedAt: null
            }
        };
    }


    async triggerDumpImport() {
        if (this.isRunning || this.dumpImportRunning) {
            return { success: false, message: 'Indexer is already running' };
        }

        this.indexDumpCatalog().catch(e => {
            log.error({ err: e.message }, 'Manual DumpImport trigger failed');
        });

        return { success: true, message: 'DumpImport indexing started' };
    }


    async resetDumpImportState() {
        const DUMP_IMPORT_STATE_KEY = 'indexer:skipdb_state';
        await cacheRepository.setCache(DUMP_IMPORT_STATE_KEY, {
            importDumpAt: null,
            episodeIndex: 0,
            watermark: null,
            lastRun: null
        });
        return { success: true, message: 'DumpImport state reset' };
    }


    async getMediaLookupState() {
        const MEDIA_LOOKUP_STATE_KEY = 'indexer:theintrodb_state';
        const state = await cacheRepository.getCache(MEDIA_LOOKUP_STATE_KEY) || {
            showIndex: 0,
            checkedShows: [],
            lastRun: null,
            stats: {
                totalSegmentsImported: 0,
                totalEpisodesChecked: 0,
                totalLookups: 0,
                showsWithData: 0,
                lastCycleSegments: 0,
                skippedNullEnd: 0,
                mismatches: 0,
                startedAt: null
            }
        };
        return {
            checkedShowsCount: state.checkedShows.length,
            lastRun: state.lastRun,
            isRunning: this.isRunning,
            recentlyChecked: state.checkedShows.slice(-10),
            stats: state.stats || {
                totalSegmentsImported: 0,
                totalEpisodesChecked: 0,
                totalLookups: 0,
                showsWithData: 0,
                lastCycleSegments: 0,
                skippedNullEnd: 0,
                mismatches: 0,
                startedAt: null
            }
        };
    }


    async triggerMediaLookupIndex() {
        if (this.isRunning) {
            return { success: false, message: 'Indexer is already running' };
        }

        this.indexMediaLookupCatalog().catch(e => {
            log.error({ err: e.message }, 'Manual MediaLookup trigger failed');
        });

        return { success: true, message: 'MediaLookup indexing started' };
    }


    async resetMediaLookupState() {
        const MEDIA_LOOKUP_STATE_KEY = 'indexer:theintrodb_state';
        await cacheRepository.setCache(MEDIA_LOOKUP_STATE_KEY, {
            showIndex: 0,
            checkedShows: [],
            lastRun: null
        });
        return { success: true, message: 'MediaLookup state reset' };
    }


    async getIntroLookupState() {
        const INTRO_LOOKUP_STATE_KEY = 'indexer:introdb_state';
        const state = await cacheRepository.getCache(INTRO_LOOKUP_STATE_KEY) || {
            showIndex: 0,
            checkedShows: [],
            lastRun: null,
            stats: {
                totalSegmentsImported: 0,
                totalEpisodesChecked: 0,
                showsWithData: 0,
                lastCycleSegments: 0,
                startedAt: null
            }
        };
        return {
            checkedShowsCount: state.checkedShows.length,
            lastRun: state.lastRun,
            isRunning: this.isRunning,
            recentlyChecked: state.checkedShows.slice(-10),
            stats: state.stats || {
                totalSegmentsImported: 0,
                totalEpisodesChecked: 0,
                showsWithData: 0,
                lastCycleSegments: 0,
                startedAt: null
            }
        };
    }


    async triggerIntroLookupIndex() {
        if (this.isRunning) {
            return { success: false, message: 'Indexer is already running' };
        }


        this.indexIntroLookupCatalog().catch(e => {
            log.error({ err: e.message }, 'Manual IntroLookup trigger failed');
        });

        return { success: true, message: 'IntroLookup indexing started' };
    }


    async resetIntroLookupState() {
        const INTRO_LOOKUP_STATE_KEY = 'indexer:introdb_state';
        await cacheRepository.setCache(INTRO_LOOKUP_STATE_KEY, {
            showIndex: 0,
            checkedShows: [],
            lastRun: null
        });
        return { success: true, message: 'IntroLookup state reset' };
    }
}

module.exports = new IndexerService();
module.exports.mapDumpSegment = mapDumpSegment;
module.exports.createDumpObjectParser = createDumpObjectParser;
module.exports.isDuplicateSegment = isDuplicateSegment;
module.exports.fetchDumpGeneratedAt = fetchDumpGeneratedAt;
module.exports.resolveDumpUrl = resolveDumpUrl;
