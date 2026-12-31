const axios = require('axios');
const catalogRepository = require('../repositories/catalog.repository');
const consensus = require('./consensus');
const log = require('../utils/logger').catalog;
const { fetchMetadataFromProvider } = require('../utils/data-provider');
const { parseFullId } = require('../utils/validate');
const { isPlausibleEpisode, parseEpisodeKey, catalogSegmentTotal } = require('../utils/coverage');
const externalIdMap = require('./external-id-map');
const showUniverse = require('./show-universe');
const { rankByTitleQuery } = require('../utils/title-rank');
const { rankFuzzyTitles } = require('../utils/title-fuzzy');

async function ensureInit() {
    await catalogRepository.ensureInit();
}

// ---------------------------------------------------------------------------
// Weekly skip counts (arm127, design audit 4.3): "Most skipped this
// week" ranks catalog shows by the skip events clients reported in
// the last 7 days. Skip events (type 'skip') carry the episode's
// videoId, and the events collection keeps 7 days of raw rows, so
// the window is a true 7 days, counted from the same data the daily
// rollups summarize. The aggregate is cached in memory for 15
// minutes: the catalog sort is a browse interaction and must never
// pay a full events scan per page.
// ---------------------------------------------------------------------------
const WEEKLY_SKIPS_TTL_MS = 15 * 60 * 1000;
const WEEKLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
let weeklySkipsCache = { at: 0, counts: null };

// Pure ordering for the weekly sort, exported for tests: most
// reported skips first; ties (and shows with no reported skips)
// keep the order the caller supplied, which getCatalogData sets to
// totalSegments desc, title asc, so the tail of the list is still
// the most-covered shows rather than noise.
function sortByWeeklyCounts(items, counts) {
    return items
        .map((item, index) => ({ item, index, n: (counts && counts.get(item.imdbId)) || 0 }))
        .sort((a, b) => (b.n - a.n) || (a.index - b.index))
        .map((entry) => entry.item);
}

async function getWeeklySkipCounts(now = Date.now()) {
    if (weeklySkipsCache.counts && (now - weeklySkipsCache.at) < WEEKLY_SKIPS_TTL_MS) {
        return weeklySkipsCache.counts;
    }
    const counts = new Map();
    try {
        const mongoService = require('./mongodb');
        const events = await mongoService.getCollection('events');
        if (events) {
            const since = new Date(now - WEEKLY_WINDOW_MS);
            const rows = await events.aggregate([
                { $match: { type: 'skip', ts: { $gte: since }, videoId: { $regex: '^tt\\d+:' } } },
                { $project: { show: { $arrayElemAt: [{ $split: ['$videoId', ':'] }, 0] } } },
                { $group: { _id: '$show', n: { $sum: 1 } } }
            ]).toArray();
            for (const row of rows) counts.set(row._id, row.n);
        }
    } catch (e) {
        // The weekly sort degrades to the coverage order rather
        // than failing the listing.
        log.error({ err: e.message }, 'Weekly skip counts failed');
    }
    weeklySkipsCache = { at: now, counts };
    return counts;
}


async function fetchMetadata(imdbId) {
    let data = null;

    try {
        data = await fetchMetadataFromProvider(imdbId);
    } catch (error) {
        log.error({ err: error.message, imdbId }, 'Metadata provider error');
    }


    if (!data) {
        try {
            const type = imdbId.startsWith('tt') ? (await isSeries(imdbId) ? 'series' : 'movie') : 'series';
            const response = await axios.get(`https://v3-cinemeta.strem.io/meta/${type}/${imdbId}.json`);
            const meta = response.data?.meta;
            if (meta) {
                data = {
                    Title: meta.name,
                    Year: meta.year || meta.releaseInfo || "????",
                    Poster: meta.poster || null
                };
            }
        } catch (error) {
            log.error({ err: error.message }, 'Cinemeta Fallback Error');
        }
    }


    if (!data) {
        data = {
            Title: imdbId,
            Year: "????",
            Poster: null
        };
    }

    return data;
}


async function isSeries(imdbId) {
    try {
        const res = await axios.get(`https://v3-cinemeta.strem.io/meta/series/${imdbId}.json`);
        return !!res.data?.meta;
    } catch { return false; }
}


// arm116: the catalog is a baked surface, and baked surfaces
// refuse implausible episode numbering (utils/coverage). Every
// write path funnels through these two helpers: one strips any
// implausible episode keys a doc already carries (self-healing
// on every touch, so pre-gate garbage leaves the bake the first
// time the show is written again), and one derives the doc's
// totalSegments as what the field has always claimed to be: the
// number of baked segment timings, summed over the plausible
// episodes. (It previously stored the episode-entry count,
// which the catalog table and the show page then displayed as
// "segments" / "skip times": audit round 2, D2.)
function purgeImplausibleEpisodes(media) {
    if (!media || !media.episodes) return 0;
    let removed = 0;
    for (const key of Object.keys(media.episodes)) {
        if (!parseEpisodeKey(key)) {
            delete media.episodes[key];
            removed++;
        }
    }
    return removed;
}

function deriveTotalSegments(media) {
    return catalogSegmentTotal(media && media.episodes);
}

// Search by provider ID (arm116, audit D5): a "tmdb:<n>" or
// "tvdb:<n>" query, or a bare number, resolves through the
// arm109 external ID map with the same identity rules as
// /api/v1/universe (the map must agree on exactly one IMDb ID).
// Returns null when the query is not ID-shaped at all, else the
// resolved IMDb IDs (possibly none).
async function resolveProviderQueryToImdbIds(q) {
    const query = String(q || '').trim();
    if (/^(tmdb|tvdb):\d{1,10}$/i.test(query)) {
        const resolved = await externalIdMap.resolveReadId(query.toLowerCase());
        return /^tt\d+$/.test(resolved) ? [resolved] : [];
    }
    if (/^\d{1,10}$/.test(query)) {
        const ids = new Set();
        for (const provider of ['tmdb', 'tvdb']) {
            const resolved = await externalIdMap.resolveReadId(`${provider}:${query}`);
            if (/^tt\d+$/.test(resolved)) ids.add(resolved);
        }
        return [...ids];
    }
    return null;
}

// The shared title ranking lives in utils/title-rank (arm122,
// audit round 4 P2) so every search surface applies the one
// rule; it is re-exported here for the route's convenience.

// Universe fallback for provider ID queries (arm122, audit
// round 4 M1): the arm116 resolution above only reaches shows
// the catalog carries. A TMDB or TVDB ID whose show exists only
// in the show universe (no timings yet) resolved to nothing on
// every search surface, even though the show has a live page and
// the universe endpoint resolves it. This answers from the
// universe with the same identity rules as resolveShowIdentity:
// the external ID map first, then the universe record behind any
// of the show's IDs. Returns null when the query is not a
// provider ID form, when the show turns out to be carried after
// all (the catalog path owns it), or when the universe does not
// know the ID either.
async function resolveUniverseShowByProviderQuery(q) {
    const query = String(q || '').trim().toLowerCase();
    let forms = null;
    const prefixed = /^(tmdb|tvdb):(\d{1,10})$/.exec(query);
    if (prefixed) {
        forms = [{ provider: prefixed[1], n: parseInt(prefixed[2], 10) }];
    } else if (/^\d{1,10}$/.test(query)) {
        const n = parseInt(query, 10);
        forms = [{ provider: 'tmdb', n }, { provider: 'tvdb', n }];
    }
    if (!forms) return null;

    await ensureInit();
    for (const { provider, n } of forms) {
        let mappedImdb = null;
        try {
            const resolved = await externalIdMap.resolveReadId(`${provider}:${n}`);
            if (/^tt\d+$/.test(resolved)) mappedImdb = resolved;
        } catch { /* a map miss is a normal outcome */ }
        if (mappedImdb && await catalogRepository.findByImdbId(mappedImdb)) {
            continue; // carried: the catalog path owns this show
        }
        let record = null;
        if (mappedImdb) record = showUniverse.getByImdb(mappedImdb);
        if (!record) record = provider === 'tmdb' ? showUniverse.getByTmdb(n) : showUniverse.getByTvdb(n);
        if (!record || !record.title) continue;
        const imdbId = record.imdbId || mappedImdb || null;
        if (imdbId && await catalogRepository.findByImdbId(imdbId)) {
            continue; // carried under the universe record's own IMDb ID
        }
        const tmdbId = record.tmdbId || (provider === 'tmdb' ? n : null);
        const tvdbId = record.tvdbId || (provider === 'tvdb' ? n : null);
        return {
            imdbId,
            tmdbId,
            tvdbId,
            title: record.title,
            year: Number.isInteger(record.year) ? record.year : null,
            canonicalId: imdbId || (tmdbId ? `tmdb:${tmdbId}` : `tvdb:${tvdbId}`)
        };
    }
    // A miss may only mean the universe has not been built yet in
    // this process; kick the background build so the next look can
    // answer, the same courtesy the show page route extends.
    showUniverse.ensureFresh().catch(() => { });
    return null;
}

// A universe identity shaped like a catalog doc, so the search
// serializers render the show with zero coverage under the
// canonical ID its show page answers to. episodes is empty and
// there is no poster: the universe carries neither.
function universeShowToCatalogDoc(identity) {
    if (!identity) return null;
    return {
        imdbId: identity.imdbId,
        title: identity.title,
        year: identity.year,
        type: 'series',
        poster: null,
        episodes: {},
        totalSegments: 0,
        canonicalId: identity.canonicalId,
        universeOnly: true
    };
}

async function registerShow(videoId, segmentCount = null, segments = null) {
    const parsed = parseFullId(videoId);
    const imdbId = parsed.seriesId;

    if (!/^tt\d+$/.test(imdbId || '')) {
        log.warn({ imdbId }, 'Rejected invalid ID');
        return;
    }

    // Raw parts, not parsed.season: parseFullId maps season 0
    // (specials) to null, and season 0 is a real season the old
    // naive parse silently never registered (its `season &&`
    // test treated 0 as absent), which is part of how the
    // catalog fell behind the segment store. An episode only
    // registers when its numbering is plausible (arm116): a
    // season numbered 46474 or an episode numbered NaN can no
    // longer enter the bake.
    let season = null;
    let episode = null;
    if (parsed.isEpisode) {
        const raw = String(videoId).split(':');
        const s = Number(raw[1]);
        const e = Number(raw[2]);
        if (isPlausibleEpisode(s, e)) {
            season = s;
            episode = e;
        }
    }

    await ensureInit();
    let media = await catalogRepository.findByImdbId(imdbId);


    if (media && !segments) {
        const lastUpdated = new Date(media.lastUpdated).getTime();
        const now = Date.now();
        const age = now - lastUpdated;


        if (age < 24 * 60 * 60 * 1000) return;
    }

    if (!media) {
        const meta = await fetchMetadata(imdbId);
        if (!meta) return;

        media = {
            imdbId,
            title: meta.Title,
            year: meta.Year,
            poster: meta.Poster,
            type: season !== null && episode !== null ? 'series' : 'movie',
            episodes: {},
            addedAt: new Date().toISOString(),
            lastUpdated: new Date().toISOString(),
            totalSegments: 0
        };
    }

    // Type is evidence-based, not first-touch-based: a title first
    // seen through a bare IMDb ID used to be stamped 'movie'
    // forever, even after hundreds of episodes were registered
    // under it (Breaking Bad, Dexter, One Piece all shipped that
    // way). Episodes existing settles it: the title is a series.
    // The legacy 'show' spelling normalizes to 'series' on write.
    if (media.type === 'show') media.type = 'series';
    if (season !== null && episode !== null && media.type !== 'series') media.type = 'series';

    purgeImplausibleEpisodes(media);

    if (season !== null && episode !== null) {
        const epKey = `${season}:${episode}`;
        if (!media.episodes) media.episodes = {};
        if (!media.episodes[epKey]) {
            media.episodes[epKey] = { season, episode, count: 0 };
        }

        if (segmentCount !== null) {
            media.episodes[epKey].count = segmentCount;
        } else {
            media.episodes[epKey].count++;
        }

        if (segments) {
            media.episodes[epKey].segments = segments;
        }
    }

    media.totalSegments = deriveTotalSegments(media);
    media.lastUpdated = new Date().toISOString();

    await catalogRepository.upsertCatalogEntry(imdbId, media);
}


async function bakeShowSegments(imdbId, segmentsByEpisode) {
    await ensureInit();
    let media = await catalogRepository.findByImdbId(imdbId);
    if (!media) {

        await registerShow(imdbId + ":1:1", 0);
        media = await catalogRepository.findByImdbId(imdbId);
    }

    if (!media) return;
    if (!media.episodes) media.episodes = {};

    // arm116: implausible keys are refused at the bake (a
    // segmentsByEpisode key like "46474:11" or "1:NaN" creates
    // no entry), and any the doc already carries are purged, so
    // a bake can never republish numbering the gate rejects.
    purgeImplausibleEpisodes(media);

    for (const [epKey, segments] of Object.entries(segmentsByEpisode)) {
        if (!parseEpisodeKey(epKey)) continue;
        const [s, e] = epKey.split(':').map(Number);
        if (!media.episodes[epKey]) {
            media.episodes[epKey] = { season: s, episode: e, count: 0 };
        }


        if (Array.isArray(segments)) {
            media.episodes[epKey].segments = segments;
            media.episodes[epKey].count = segments.length;
        } else if (typeof segments === 'number') {
            media.episodes[epKey].count = segments;
        } else if (typeof segments === 'object') {

            media.episodes[epKey].count = segments.count || 0;
        }
    }

    media.totalSegments = deriveTotalSegments(media);
    media.lastUpdated = new Date().toISOString();
    await catalogRepository.upsertCatalogEntry(imdbId, media);
}


async function getShowByImdbId(imdbId) {
    await ensureInit();
    return await catalogRepository.findByImdbId(imdbId);
}

// Metadata-only show read (no baked segments) for callers that
// get their segment data from the segment summary instead of
// the bake; see CatalogRepository.findShowMetaByImdbId.
async function getShowMetaByImdbId(imdbId) {
    await ensureInit();
    return await catalogRepository.findShowMetaByImdbId(imdbId);
}

// Season-sliced show read for the season route: the doc with
// only the requested season's episodes, cut server-side; see
// CatalogRepository.findShowSeasonByImdbId. The route only
// enumerates episode keys from the doc, so the other seasons'
// entries (most of a large show's bytes) never cross the wire.
async function getShowSeasonByImdbId(imdbId, season) {
    await ensureInit();
    return await catalogRepository.findShowSeasonByImdbId(imdbId, season);
}

async function getShowByTitle(title) {
    await ensureInit();
    return await catalogRepository.findByTitle(title);
}

// Typo-tolerant fallback (arm136): when every exact path in a
// title search has found nothing, score the query against the
// whole catalog's titles with the fuzzy matcher (utils/title-
// fuzzy) and answer with the closest shows. The candidate pool
// is the catalog's title index, cached for ten minutes: a typo
// search is rare (it only happens after an exact search came
// back empty), and titles change slowly. The fallback never
// runs for an ID-shaped query: resolveProviderQueryToImdbIds
// returns null only for queries that are not IDs at all, and
// the callers gate on exactly that, so ID lookups and the
// universe fallback keep their behavior byte for byte. It also
// never runs when the exact search found anything, so an exact
// title or a working substring query returns precisely what it
// returned before.
const TITLE_INDEX_TTL_MS = 10 * 60 * 1000;
let titleIndexCache = { at: 0, rows: null };

async function getTitleIndex() {
    const now = Date.now();
    if (titleIndexCache.rows && now - titleIndexCache.at < TITLE_INDEX_TTL_MS) {
        return titleIndexCache.rows;
    }
    const rows = await catalogRepository.listTitleIndex();
    titleIndexCache = { at: now, rows };
    return rows;
}

// Ranked fuzzy matches over the catalog's titles:
// [{ imdbId, title, score }], best first, capped. Exported for
// the /api/search route's local leg as well as the two catalog
// paths below.
async function fuzzyTitleMatches(query, limit = 20) {
    const q = String(query || '').trim();
    if (q.length < 3) return [];
    const pool = await getTitleIndex();
    return rankFuzzyTitles(pool, q, (row) => row.title, { limit })
        .map(({ item, score }) => ({ imdbId: item.imdbId, title: item.title, score }));
}

// The fallback as full catalog docs, in fuzzy rank order, for
// the search serializers that shape docs themselves.
async function fuzzySearchCatalogTitles(query, limit = 20) {
    const matches = await fuzzyTitleMatches(query, limit);
    const docs = [];
    for (const match of matches) {
        if (!match.imdbId) continue;
        const doc = await catalogRepository.findByImdbId(match.imdbId);
        if (doc) docs.push(doc);
    }
    return docs;
}

// Player v2 catalog search (SPEC section 6 addition 1): OUR catalog
// only, no external provider merge. A bare IMDb ID matches exactly;
// anything else is a title search ranked prefix-first, then
// alphabetical, so "Breaking" surfaces "Breaking Bad" ahead of titles
// that merely contain the word. Returns raw catalog docs (the caller
// shapes them and adds segment coverage).
async function searchCatalogTitles(query, limit = 20) {
    await ensureInit();
    const q = String(query || '').trim();
    if (!q) return [];
    if (/^tt\d+$/i.test(q)) {
        const doc = await catalogRepository.findByImdbId(q.toLowerCase());
        return doc ? [doc] : [];
    }
    const cap = Math.min(100, Math.max(1, parseInt(limit) || 20));
    // Provider ID forms (arm116, audit D5): "tmdb:209867",
    // "tvdb:424536", or a bare number that is one of those IDs.
    // The prefixed form is unambiguously an ID query, so it
    // answers from the map alone; a bare number can also be a
    // title ("1917"), so its resolutions lead and title matches
    // follow, deduplicated.
    const providerIds = await resolveProviderQueryToImdbIds(q);
    if (providerIds !== null && /^(tmdb|tvdb):/i.test(q)) {
        const docs = [];
        for (const id of providerIds) {
            const doc = await catalogRepository.findByImdbId(id);
            if (doc) docs.push(doc);
        }
        // Universe fallback (arm122, M1): a prefixed ID the
        // catalog does not carry can still name a universe show.
        if (!docs.length) {
            const doc = universeShowToCatalogDoc(await resolveUniverseShowByProviderQuery(q));
            if (doc) docs.push(doc);
        }
        return docs.slice(0, cap);
    }
    // Over-fetch candidates so the shared ranking has something
    // to rank; the repository returns them title-sorted.
    const candidates = await catalogRepository.searchTitles(q, 100);
    const ranked = rankByTitleQuery(candidates, q, (doc) => doc.title);
    let out;
    if (providerIds && providerIds.length) {
        const resolvedDocs = [];
        for (const id of providerIds) {
            const doc = await catalogRepository.findByImdbId(id);
            if (doc) resolvedDocs.push(doc);
        }
        const seen = new Set(resolvedDocs.map(d => d.imdbId));
        out = [...resolvedDocs, ...ranked.filter(d => !seen.has(d.imdbId))].slice(0, cap);
    } else {
        out = ranked.slice(0, cap);
    }
    // Universe fallback (arm122, M1): a bare number that is a
    // provider ID for an untimed show, with no catalog match at
    // all, still names that show.
    if (!out.length && providerIds !== null) {
        const doc = universeShowToCatalogDoc(await resolveUniverseShowByProviderQuery(q));
        if (doc) out = [doc];
    }
    // Typo fallback (arm136): nothing above found anything and
    // the query is not ID-shaped in any form (providerIds is
    // null only then), so a misspelled title gets its closest
    // catalog matches instead of an empty result. The fallback
    // is a courtesy on top of an already-empty answer, so its
    // own failure can never break the search: the empty result
    // stands.
    if (!out.length && providerIds === null) {
        try {
            out = await fuzzySearchCatalogTitles(q, cap);
        } catch {
            out = [];
        }
    }
    return out;
}


async function getCatalogData(page = 1, limit = 1000, search = '', sort = { title: 1 }) {
    await ensureInit();
    const skip = (page - 1) * limit;

    // The listing is "shows with at least one indexed episode".
    // That used to ride on totalSegments > 0 back when the field
    // stored the episode-entry count; since arm116 the field
    // stores the baked segment total (utils/coverage), so the
    // episode test is spelled out instead. The listed set is the
    // same one the old invariant produced.
    const query = {
        title: { $nin: [null, 'null', 'undefined', 'Unknown Title', ''] },
        year: { $nin: [null, '????', ''] },
        $expr: { $gt: [{ $size: { $objectToArray: { $ifNull: ['$episodes', {}] } } }, 0] }
    };

    // A provider ID in the catalog search box (arm116, audit
    // D5) restricts the listing to the show it resolves to,
    // instead of regex-matching titles for a number no title
    // contains.
    let effectiveSearch = search;
    let searchProviderIds = null;
    if (search) {
        searchProviderIds = await resolveProviderQueryToImdbIds(search);
        if (searchProviderIds !== null && searchProviderIds.length) {
            query.imdbId = { $in: searchProviderIds };
            effectiveSearch = '';
        }
    }

    let items, total, filteredTotal;
    if (sort && typeof sort.weeklySkips === 'number') {
        // Weekly sort (arm127): the ranking key lives in the events
        // collection, not on the catalog document, so it cannot be
        // a Mongo sort. Fetch the filtered listing in coverage
        // order (the repository projects the episode map out, so
        // the full filtered set is a light read), order it by the
        // weekly counts in memory, then take the requested page.
        const all = await catalogRepository.getCatalogData(
            query, 0, 20000, effectiveSearch, { totalSegments: -1, title: 1 }
        );
        total = all.total;
        filteredTotal = all.filteredTotal;
        const counts = await getWeeklySkipCounts();
        const ordered = sort.weeklySkips < 0
            ? sortByWeeklyCounts(all.items, counts)
            : sortByWeeklyCounts(all.items, counts).reverse();
        items = ordered.slice(skip, skip + limit);
    } else {
        ({ items, total, filteredTotal } = await catalogRepository.getCatalogData(query, skip, limit, effectiveSearch, sort));
    }

    // Typo fallback (arm136): the search matched nothing and is
    // not ID-shaped (searchProviderIds is null only then), so
    // answer with the closest title matches instead of the
    // empty state. The matches pass through the same listing
    // query (a show still needs indexed episodes to list), the
    // fuzzy order replaces the listing order, and the filtered
    // count describes the match set; the unfiltered total is
    // untouched.
    if (search && filteredTotal === 0 && searchProviderIds === null) {
        // Same courtesy rule as the title search: a failure
        // inside the fallback leaves the empty page exactly as
        // it was.
        try {
            const matches = await fuzzyTitleMatches(search, 200);
            if (matches.length) {
                const ids = matches.map((m) => m.imdbId).filter(Boolean);
                const pool = await catalogRepository.getCatalogData(
                    { ...query, imdbId: { $in: ids } }, 0, Math.max(1, ids.length), '', { title: 1 }
                );
                const byId = new Map(pool.items.map((item) => [item.imdbId, item]));
                const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
                filteredTotal = ordered.length;
                items = ordered.slice(skip, skip + limit);
            }
        } catch {
            // The empty page stands.
        }
    }

    // Universe fallback (arm122, audit round 4 M1): a provider ID
    // search that matched nothing in the catalog can still name a
    // real show the universe knows and the show pages serve.
    // Surface it as a single zero-coverage row under its canonical
    // ID, so the catalog search lands on the show instead of the
    // empty state that tells the visitor to add a show that
    // already has a page.
    if (search && filteredTotal === 0 && page === 1 && searchProviderIds !== null) {
        const identity = await resolveUniverseShowByProviderQuery(search);
        if (identity) {
            return {
                lastUpdated: new Date().toISOString(),
                media: {
                    [identity.canonicalId]: {
                        imdbId: identity.imdbId,
                        title: identity.title,
                        year: identity.year,
                        poster: null,
                        type: 'series',
                        episodes: {},
                        totalSegments: 0,
                        // Tagged so the catalog route can tell the
                        // listing's caption that this row is not a
                        // catalog show with indexed episodes
                        // (arm125, the arm122 wording residual).
                        universeOnly: true,
                        lastUpdated: new Date().toISOString()
                    }
                },
                total,
                filteredTotal: 1,
                pagination: { page, limit, total: 1, pages: 1 }
            };
        }
    }

    const media = {};
    items.forEach(item => {
        const { ...rest } = item;
        media[item.imdbId] = rest;
    });

    return {
        lastUpdated: new Date().toISOString(),
        media,
        total,
        filteredTotal,
        pagination: {
            page,
            limit,
            total: filteredTotal,
            pages: Math.ceil(filteredTotal / limit)
        }
    };
}


async function getCatalogStats() {
    await ensureInit();
    const query = {
        title: { $nin: [null, 'null', 'undefined', 'Unknown Title', ''] },
        year: { $nin: [null, '????', ''] }
    };
    return await catalogRepository.getCatalogStats(query);
}


async function repairCatalog(allSkips) {
    if (!allSkips) return;

    const skipKeys = Object.keys(allSkips);
    log.info({ count: skipKeys.length }, 'Running database-only catalog sync');

    if (skipKeys.length < 5) {
        log.warn('Aborting repair: Source of truth looks suspicious');
        return;
    }

    let changes = 0;
    const showMap = {};

    // Moderation V2: a catalog re-sync must bake the SERVED set, not
    // the raw segments — baking raw is how a lone bad segment once
    // shadowed an agreeing cluster in the baked entry. This mirrors
    // skip-service's read gate (visibility, then consensus) without
    // importing it (skip-service requires this module). With the flag
    // off it is exactly the legacy raw bake.
    const bakeFilter = (fullId, segments) => {
        let out = segments || [];
        if (process.env.SOFT_DELETE_V2 === 'true') out = out.filter(s => !s.deletedAt);
        if (process.env.VALIDATION_V2 === 'true') out = out.filter(s => !s.heldSeries);
        out = out.filter(s => !s.quarantined);
        if (process.env.MODERATION_V2 === 'true') {
            out = out.filter(s => !s.held);
            out = consensus.selectServedSegments(out.map(s => ({ ...s, videoId: fullId })));
        }
        return out;
    };

    for (const [fullId, segments] of Object.entries(allSkips)) {
        // Canonical parse (Loop 7, audit F14): the naive parts[0..2]
        // split turned every kitsu episode into a bogus 'kitsu' show
        // with season = the kitsu id, so Kitsu series never baked.
        const parsed = parseFullId(fullId);
        if (!parsed.isEpisode) continue;

        const imdbId = parsed.seriesId;
        let season = parsed.season;
        const episode = parsed.episode;
        // parseFullId maps season 0 to null; recover it from the
        // raw parts for the IMDb family so specials bake under
        // their real season (arm116).
        if (season === null && /^tt\d+$/.test(imdbId)) {
            const raw = String(fullId).split(':');
            if (/^\d+$/.test(raw[1] || '')) season = parseInt(raw[1], 10);
        }
        // Implausible numbering never enters the bake (arm116).
        if (!isPlausibleEpisode(season, episode)) continue;
        const epKey = `${season}:${episode}`;

        if (!showMap[imdbId]) showMap[imdbId] = {};
        showMap[imdbId][epKey] = bakeFilter(fullId, segments);
    }


    for (const [imdbId, episodes] of Object.entries(showMap)) {
        try {
            await bakeShowSegments(imdbId, episodes);
            changes++;
            if (changes % 50 === 0) log.info({ changes }, 'Synced shows');
        } catch (e) {
            log.error({ imdbId, err: e.message }, 'Failed to sync show');
        }
    }

    log.info({ totalProcessed: changes }, 'Database Rebuild/Sync Complete');
}

module.exports = {
    registerShow,
    getCatalogData,
    repairCatalog,
    getCatalogStats,
    bakeShowSegments,
    getShowByImdbId,
    getShowMetaByImdbId,
    getShowSeasonByImdbId,
    getShowByTitle,
    searchCatalogTitles,
    fuzzySearchCatalogTitles,
    fuzzyTitleMatches,
    fetchMetadata,
    resolveProviderQueryToImdbIds,
    resolveUniverseShowByProviderQuery,
    universeShowToCatalogDoc,
    rankByTitleQuery,
    getWeeklySkipCounts,
    sortByWeeklyCounts
};
