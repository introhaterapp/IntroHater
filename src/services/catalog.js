const axios = require('axios');
const catalogRepository = require('../repositories/catalog.repository');
const consensus = require('./consensus');
const log = require('../utils/logger').catalog;
const { fetchMetadataFromProvider } = require('../utils/data-provider');
const { parseFullId } = require('../utils/validate');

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


async function registerShow(videoId, segmentCount = null, segments = null) {
    const parts = String(videoId).split(':');
    const imdbId = parts[0];

    if (!imdbId.match(/^tt\d+$/)) {
        log.warn({ imdbId }, 'Rejected invalid ID');
        return;
    }

    const season = parts[1] ? parseInt(parts[1]) : null;
    const episode = parts[2] ? parseInt(parts[2]) : null;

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
            type: season && episode ? 'series' : 'movie',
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
    if (season && episode && media.type !== 'series') media.type = 'series';

    if (season && episode) {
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

    media.totalSegments = Object.keys(media.episodes || {}).length;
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

    for (const [epKey, segments] of Object.entries(segmentsByEpisode)) {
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

    media.totalSegments = Object.keys(media.episodes).length;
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
    return [...prefix, ...rest].slice(0, cap);
}


async function getCatalogData(page = 1, limit = 1000, search = '', sort = { title: 1 }) {
    await ensureInit();
    const skip = (page - 1) * limit;

    const query = {
        title: { $nin: [null, 'null', 'undefined', 'Unknown Title', ''] },
        year: { $nin: [null, '????', ''] },
        totalSegments: { $gt: 0 }
    };

    const { items, total, filteredTotal } = await catalogRepository.getCatalogData(query, skip, limit, search, sort);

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
        const season = parsed.season;
        const episode = parsed.episode;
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
    fetchMetadata
};
