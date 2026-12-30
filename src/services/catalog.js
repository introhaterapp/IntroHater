const axios = require('axios');
const catalogRepository = require('../repositories/catalog.repository');
const consensus = require('./consensus');
const log = require('../utils/logger').catalog;
const { fetchMetadataFromProvider } = require('../utils/data-provider');
const { parseFullId } = require('../utils/validate');
const { isPlausibleEpisode, parseEpisodeKey, catalogSegmentTotal } = require('../utils/coverage');
const externalIdMap = require('./external-id-map');

async function ensureInit() {
    await catalogRepository.ensureInit();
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
        return docs.slice(0, cap);
    }
    // Over-fetch candidates so the prefix-first ranking has something
    // to rank; the repository returns them title-sorted.
    const candidates = await catalogRepository.searchTitles(q, 100);
    const needle = q.toLowerCase();
    const prefix = [];
    const rest = [];
    for (const doc of candidates) {
        const title = String(doc.title || '').toLowerCase();
        if (title.startsWith(needle)) prefix.push(doc);
        else rest.push(doc);
    }
    const ranked = [...prefix, ...rest];
    if (providerIds && providerIds.length) {
        const resolvedDocs = [];
        for (const id of providerIds) {
            const doc = await catalogRepository.findByImdbId(id);
            if (doc) resolvedDocs.push(doc);
        }
        const seen = new Set(resolvedDocs.map(d => d.imdbId));
        return [...resolvedDocs, ...ranked.filter(d => !seen.has(d.imdbId))].slice(0, cap);
    }
    return ranked.slice(0, cap);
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
    if (search) {
        const providerIds = await resolveProviderQueryToImdbIds(search);
        if (providerIds !== null && providerIds.length) {
            query.imdbId = { $in: providerIds };
            effectiveSearch = '';
        }
    }

    const { items, total, filteredTotal } = await catalogRepository.getCatalogData(query, skip, limit, effectiveSearch, sort);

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
    fetchMetadata,
    resolveProviderQueryToImdbIds
};
