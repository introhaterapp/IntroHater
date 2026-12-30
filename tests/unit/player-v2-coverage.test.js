// Player v2 coverage (SPEC section 6 addition 1), arm116 shape:
// getShowCoverage is a thin adapter over the ONE shared coverage
// derivation (src/utils/coverage.computeCoverage) that the show
// page header, the episodes payload, and the catalog bake also
// read, so the surfaces cannot disagree (audit round 2, D2). It
// reads the two baked stores (catalog episode map + segment
// summary); a show with no completed summary gets the same
// derivation over a live fold of its rows. Real skip-service,
// mocked repositories (the mock set mirrors duration-observations).
//
// Semantics note: `episodesWithSkips` is the derivation's
// episodes-with-timings count (episodes carrying at least one
// serving/verified timing), the quantity the show page labels
// "episodes with timings". Before arm116 it counted episodes
// with any visible segment, which is one of the ways the search
// numbers drifted from the show page's.

jest.mock('../../src/services/mongodb', () => ({
    getCollection: jest.fn(),
    connect: jest.fn(),
    close: jest.fn()
}));
jest.mock('axios');
jest.mock('../../src/repositories/skip.repository', () => ({
    ensureInit: jest.fn().mockResolvedValue(),
    findByFullId: jest.fn().mockResolvedValue(null),
    findBySeriesId: jest.fn().mockResolvedValue([]),
    getSegmentsForShow: jest.fn().mockResolvedValue([]),
    getSegmentsForShowWithTimes: jest.fn().mockResolvedValue([]),
    getShowSegmentRows: jest.fn().mockResolvedValue([]),
    getRecentSegments: jest.fn().mockResolvedValue([]),
    getContributorBreakdown: jest.fn().mockResolvedValue([]),
    getGlobalStats: jest.fn().mockResolvedValue([{ total: 0 }]),
    getPendingModeration: jest.fn().mockResolvedValue([]),
    addSegment: jest.fn().mockResolvedValue({}),
    updateSegments: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    findOne: jest.fn().mockResolvedValue(null),
    find: jest.fn().mockResolvedValue([])
}));
jest.mock('../../src/repositories/cache.repository', () => ({
    ensureInit: jest.fn().mockResolvedValue(),
    getCache: jest.fn().mockResolvedValue(null),
    getCacheEntry: jest.fn().mockResolvedValue(null),
    setCache: jest.fn().mockResolvedValue(),
    getCacheSync: jest.fn().mockReturnValue(null)
}));
jest.mock('../../src/repositories/segment-summary.repository', () => ({
    ensureInit: jest.fn().mockResolvedValue(),
    findByImdbId: jest.fn().mockResolvedValue(null),
    upsertSummary: jest.fn().mockResolvedValue({}),
    setEpisode: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    unsetEpisode: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    setSeriesSkip: jest.fn().mockResolvedValue({ modifiedCount: 1 })
}));
jest.mock('../../src/services/ws-ticker', () => ({
    broadcast: jest.fn(),
    init: jest.fn(),
    getConnectionCount: jest.fn().mockReturnValue(0),
    close: jest.fn()
}));
jest.mock('../../src/services/catalog', () => ({
    registerShow: jest.fn().mockResolvedValue(),
    bakeShowSegments: jest.fn().mockResolvedValue(),
    getShowByImdbId: jest.fn().mockResolvedValue(null),
    getShowMetaByImdbId: jest.fn().mockResolvedValue(null),
    fetchMetadata: jest.fn().mockResolvedValue(null)
}));

const skipRepository = require('../../src/repositories/skip.repository');
const segmentSummaryRepository = require('../../src/repositories/segment-summary.repository');
const catalogService = require('../../src/services/catalog');
const skipService = require('../../src/services/skip-service');

const SERVING = { start: 10, end: 100, votes: 3 };

function metaWith(episodeKeys) {
    const episodes = {};
    for (const key of episodeKeys) episodes[key] = { count: 1 };
    return { imdbId: 'tt0903747', episodes };
}

function summaryWith(episodes, extra = {}) {
    return { imdbId: 'tt0903747', complete: true, hasSeriesSkip: false, episodes, ...extra };
}

describe('skip-service: getShowCoverage', () => {
    beforeEach(() => { jest.clearAllMocks(); });

    test('counts tracked, timed, and seasons as the union of catalog and summary', async () => {
        catalogService.getShowMetaByImdbId.mockResolvedValue(metaWith(['1:1', '1:2', '2:1']));
        segmentSummaryRepository.findByImdbId.mockResolvedValue(summaryWith({
            '1:1': { Intro: { verified: true, community: false, serving: SERVING } },
            '2:1': { Intro: { verified: true, community: false, serving: SERVING } },
            '3:5': { Intro: { verified: true, community: false, serving: SERVING } }
        }));
        const coverage = await skipService.getShowCoverage('tt0903747');
        // tracked: 1:1, 1:2, 2:1 (catalog) + 3:5 (summary only) = 4
        // timed: 1:1, 2:1, 3:5 = 3; seasons 1, 2, 3 = 3
        expect(coverage).toEqual({ episodesWithSkips: 3, episodesTracked: 4, seasonsCovered: 3 });
    });

    test('an episode with segments but no serving timing is tracked, not timed', async () => {
        catalogService.getShowMetaByImdbId.mockResolvedValue(metaWith(['1:1']));
        segmentSummaryRepository.findByImdbId.mockResolvedValue(summaryWith({
            '1:1': { Recap: { verified: false, community: true } }
        }));
        const coverage = await skipService.getShowCoverage('tt0903747');
        expect(coverage).toEqual({ episodesWithSkips: 0, episodesTracked: 1, seasonsCovered: 1 });
    });

    test('implausible episode keys are quarantined out of the counts', async () => {
        catalogService.getShowMetaByImdbId.mockResolvedValue(metaWith(['1:1', '46474:11']));
        segmentSummaryRepository.findByImdbId.mockResolvedValue(summaryWith({
            '46474:11': { Intro: { verified: true, community: false, serving: SERVING } },
            '1:0': { Intro: { verified: true, community: false, serving: SERVING } }
        }));
        const coverage = await skipService.getShowCoverage('tt0903747');
        expect(coverage).toEqual({ episodesWithSkips: 0, episodesTracked: 1, seasonsCovered: 1 });
    });

    test('season 0 (specials) counts as a real season', async () => {
        catalogService.getShowMetaByImdbId.mockResolvedValue(metaWith(['0:1', '1:1']));
        segmentSummaryRepository.findByImdbId.mockResolvedValue(summaryWith({
            '0:1': { Intro: { verified: true, community: false, serving: SERVING } }
        }));
        const coverage = await skipService.getShowCoverage('tt0903747');
        expect(coverage).toEqual({ episodesWithSkips: 1, episodesTracked: 2, seasonsCovered: 2 });
    });

    test('a movie with a series-level skip counts as one tracked, timed item', async () => {
        catalogService.getShowMetaByImdbId.mockResolvedValue({ imdbId: 'tt0137523', episodes: {} });
        segmentSummaryRepository.findByImdbId.mockResolvedValue(
            summaryWith({}, { imdbId: 'tt0137523', hasSeriesSkip: true })
        );
        const coverage = await skipService.getShowCoverage('tt0137523');
        expect(coverage).toEqual({ episodesWithSkips: 1, episodesTracked: 1, seasonsCovered: 0 });
    });

    test('without a summary the same derivation runs over the live fold', async () => {
        catalogService.getShowMetaByImdbId.mockResolvedValue(metaWith(['1:1', '1:2']));
        segmentSummaryRepository.findByImdbId.mockResolvedValue(null);
        skipRepository.getShowSegmentRows.mockResolvedValue([
            { videoId: 'tt0903747:1:1', label: 'Intro', start: 10, end: 100, votes: 3, verified: true, source: 'aniskip' },
            { videoId: 'tt0903747:2:1', label: 'Intro', start: 5, end: 60, votes: 0, verified: false, source: 'user' }
        ]);
        const coverage = await skipService.getShowCoverage('tt0903747');
        // tracked: 1:1, 1:2 (catalog) + 2:1 (fold) = 3; timed: only
        // the verified 1:1 carries a serving pick = 1; seasons 2.
        expect(coverage).toEqual({ episodesWithSkips: 1, episodesTracked: 3, seasonsCovered: 2 });
    });

    test('no catalog entry and no segments is all zeros', async () => {
        catalogService.getShowMetaByImdbId.mockResolvedValue(null);
        segmentSummaryRepository.findByImdbId.mockResolvedValue(null);
        skipRepository.getShowSegmentRows.mockResolvedValue([]);
        const coverage = await skipService.getShowCoverage('tt0903747');
        expect(coverage).toEqual({ episodesWithSkips: 0, episodesTracked: 0, seasonsCovered: 0 });
    });
});

describe('skip-service: getShowCoverageFull (arm117)', () => {
    beforeEach(() => { jest.clearAllMocks(); });

    test('returns all four figures from the same derivation, totalSegments included', async () => {
        catalogService.getShowMetaByImdbId.mockResolvedValue(metaWith(['1:1', '1:2', '2:1']));
        segmentSummaryRepository.findByImdbId.mockResolvedValue(summaryWith({
            '1:1': { Intro: { verified: true, community: false, serving: SERVING } },
            '2:1': { Intro: { verified: true, community: false, serving: SERVING } },
            '3:5': { Intro: { verified: true, community: false, serving: SERVING } }
        }));
        const coverage = await skipService.getShowCoverageFull('tt0903747');
        // tracked / timed / seasons match the getShowCoverage case
        // above exactly (the same computation); totalSegments is
        // the catalog's baked count sum: 3 keys at count 1. The
        // summary-only 3:5 adds no catalog count, exactly as the
        // episodes payload derives it.
        expect(coverage).toEqual({ episodesTracked: 4, episodesWithTimings: 3, seasonsCovered: 3, totalSegments: 3 });
    });

    test('implausible keys are quarantined out of totalSegments too', async () => {
        catalogService.getShowMetaByImdbId.mockResolvedValue(metaWith(['1:1', '46474:11']));
        segmentSummaryRepository.findByImdbId.mockResolvedValue(summaryWith({
            '1:1': { Intro: { verified: true, community: false, serving: SERVING } }
        }));
        const coverage = await skipService.getShowCoverageFull('tt0903747');
        expect(coverage).toEqual({ episodesTracked: 1, episodesWithTimings: 1, seasonsCovered: 1, totalSegments: 1 });
    });

    test('a movie with a series-level skip reads one tracked, timed item and no segments', async () => {
        catalogService.getShowMetaByImdbId.mockResolvedValue({ imdbId: 'tt0137523', episodes: {} });
        segmentSummaryRepository.findByImdbId.mockResolvedValue(
            summaryWith({}, { imdbId: 'tt0137523', hasSeriesSkip: true })
        );
        const coverage = await skipService.getShowCoverageFull('tt0137523');
        expect(coverage).toEqual({ episodesTracked: 1, episodesWithTimings: 1, seasonsCovered: 0, totalSegments: 0 });
    });

    test('answers null when neither baked store knows the show', async () => {
        catalogService.getShowMetaByImdbId.mockResolvedValue(null);
        segmentSummaryRepository.findByImdbId.mockResolvedValue(null);
        skipRepository.getShowSegmentRows.mockResolvedValue([]);
        await expect(skipService.getShowCoverageFull('tt0903747')).resolves.toBeNull();
    });
});

describe('skip-service: getSegmentsForShowWithTimes wrapper', () => {
    beforeEach(() => { jest.clearAllMocks(); });

    test('passes the repository rows through', async () => {
        const rows = [{ videoId: 'tt0903747:1:1', label: 'Intro', start: 228, end: 247, votes: 3, verified: true }];
        skipRepository.getSegmentsForShowWithTimes.mockResolvedValue(rows);
        await expect(skipService.getSegmentsForShowWithTimes('tt0903747')).resolves.toEqual(rows);
        expect(skipRepository.getSegmentsForShowWithTimes).toHaveBeenCalledWith('tt0903747');
    });

    test('a store failure answers an empty list, never throws', async () => {
        skipRepository.getSegmentsForShowWithTimes.mockRejectedValue(new Error('db down'));
        await expect(skipService.getSegmentsForShowWithTimes('tt0903747')).resolves.toEqual([]);
    });
});
