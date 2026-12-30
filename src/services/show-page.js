// Show identity resolution for the universal show pages
// (arm110): one place that answers "what show is this ID, and
// do we carry it?" for the /show/<id> page route and the
// /api/v1/universe/<id> read.
//
// The ID may be an IMDb ID (tt...) or a provider form (tmdb:<n>,
// tvdb:<n>). Resolution order:
//
// 1. A provider form goes through the arm109 external ID map
//    first: when it proves an IMDb ID, that is the identity.
// 2. The show universe (Wikidata, in memory) fills the rest:
//    the record behind any of the three IDs carries the other
//    IDs, the title, and the year.
// 3. The catalog is the carried authority: a show with a
//    catalog document is carried, and its stored title, year,
//    and segment total win over the universe record.
//
// A show known to none of the three is simply not found; the
// page route answers its 404 and the API route answers its
// JSON 404, exactly the unknown-ID behavior both surfaces had
// before. Nothing here writes anything.

const catalogService = require('./catalog');
const externalIdMap = require('./external-id-map');
const showUniverse = require('./show-universe');
const skipService = require('./skip-service');
const { computeCoverage } = require('../utils/coverage');
const log = require('../utils/logger').server;

const SHOW_ID_PATTERN = /^(tt\d{7,10}|(tmdb|tvdb):\d{1,10})$/;

function parseShowId(rawId) {
    const id = String(rawId || '').trim().toLowerCase();
    if (!SHOW_ID_PATTERN.test(id)) return null;
    if (id.startsWith('tt')) return { imdbId: id, tmdbId: null, tvdbId: null };
    const [provider, num] = id.split(':');
    const n = parseInt(num, 10);
    if (!Number.isInteger(n) || n <= 0) return null;
    return provider === 'tmdb'
        ? { imdbId: null, tmdbId: n, tvdbId: null }
        : { imdbId: null, tmdbId: null, tvdbId: n };
}

async function resolveShowIdentity(rawId) {
    const parsed = parseShowId(rawId);
    if (!parsed) return { status: 'invalid' };
    let { imdbId, tmdbId, tvdbId } = parsed;

    if (!imdbId) {
        try {
            const mapped = await externalIdMap.resolveReadId(String(rawId).trim().toLowerCase());
            if (/^tt\d{7,10}$/.test(mapped)) imdbId = mapped;
        } catch (e) {
            log.warn({ err: e.message, id: rawId }, 'Show identity: external ID resolution failed');
        }
    }

    let record = null;
    if (imdbId) record = showUniverse.getByImdb(imdbId);
    if (!record && tmdbId) record = showUniverse.getByTmdb(tmdbId);
    if (!record && tvdbId) record = showUniverse.getByTvdb(tvdbId);
    if (record) {
        if (!imdbId && record.imdbId) imdbId = record.imdbId;
        if (!tmdbId && record.tmdbId) tmdbId = record.tmdbId;
        if (!tvdbId && record.tvdbId) tvdbId = record.tvdbId;
    }

    let meta = null;
    if (imdbId) {
        try {
            meta = await catalogService.getShowMetaByImdbId(imdbId);
        } catch (e) {
            log.warn({ err: e.message, imdbId }, 'Show identity: catalog meta read failed');
            meta = null;
        }
    }

    const carried = !!meta;
    if (!carried && !record) {
        // A miss may only mean the universe has not been built
        // yet in this process; kick the background build so the
        // next look can answer.
        showUniverse.ensureFresh().catch(() => { });
        return { status: 'notfound' };
    }

    // The counts come from the ONE shared coverage derivation
    // (arm116, utils/coverage) over the catalog episode map and
    // the segment summary, the same numbers the show page header,
    // the search results, and the catalog rows report. The
    // catalog doc's stored totalSegments is no longer read here:
    // before arm116 it held an episode-entry count mislabeled as
    // a segment total, and the derivation cannot drift from the
    // stores it reads.
    let coverage = { episodesTracked: 0, totalSegments: 0 };
    if (meta) {
        let summary = null;
        try {
            summary = await skipService.getShowSegmentSummary(imdbId);
        } catch (e) {
            log.warn({ err: e.message, imdbId }, 'Show identity: segment summary read failed');
        }
        coverage = computeCoverage(meta.episodes, summary);
    }
    const type = meta
        ? (coverage.episodesTracked > 0 ? 'series' : (meta.type === 'show' ? 'series' : meta.type || null))
        : 'series';
    return {
        status: 'ok',
        canonicalId: imdbId || (tmdbId ? `tmdb:${tmdbId}` : `tvdb:${tvdbId}`),
        imdbId: imdbId || null,
        tmdbId: tmdbId || null,
        tvdbId: tvdbId || null,
        title: (meta && meta.title) || (record && record.title) || null,
        year: (meta && meta.year) || (record && record.year) || null,
        type,
        carried,
        totalSegments: coverage.totalSegments,
        trackedEpisodes: coverage.episodesTracked
    };
}

module.exports = { resolveShowIdentity, parseShowId, SHOW_ID_PATTERN };
