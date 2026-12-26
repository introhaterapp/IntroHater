// Player v2 coverage (SPEC section 6 addition 1): getShowCoverage
// counts tracked vs covered episodes for one show from the catalog
// episode keys plus the visible segment store. Real skip-service,
// mocked repositories (the mock set mirrors duration-observations).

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
    fetchMetadata: jest.fn().mockResolvedValue(null)
}));

const skipRepository = require('../../src/repositories/skip.repository');
const skipService = require('../../src/services/skip-service');

describe('skip-service: getShowCoverage', () => {
    beforeEach(() => { jest.clearAllMocks(); });

    test('counts tracked, covered, and seasons from catalog keys plus segments', async () => {
        skipRepository.getSegmentsForShow.mockResolvedValue([
            { videoId: 'tt0903747:1:1', label: 'Intro', verified: true },
            { videoId: 'tt0903747:1:1', label: 'Credits', verified: true },
            { videoId: 'tt0903747:2:1', label: 'Intro', verified: false }
        ]);
        const coverage = await skipService.getShowCoverage('tt0903747', ['1:1', '1:2', '2:1']);
        // tracked: 1:1, 1:2, 2:1 = 3; covered: 1:1 and 2:1 = 2; seasons 1 and 2 = 2
        expect(coverage).toEqual({ episodesWithSkips: 2, episodesTracked: 3, seasonsCovered: 2 });
    });

    test('segments can extend tracking beyond the catalog keys', async () => {
        skipRepository.getSegmentsForShow.mockResolvedValue([
            { videoId: 'tt0903747:3:5', label: 'Intro', verified: true }
        ]);
        const coverage = await skipService.getShowCoverage('tt0903747', ['1:1']);
        expect(coverage).toEqual({ episodesWithSkips: 1, episodesTracked: 2, seasonsCovered: 2 });
    });

    test('a movie with bare-id segments counts as one tracked, covered item', async () => {
        skipRepository.getSegmentsForShow.mockResolvedValue([
            { videoId: 'tt0137523', label: 'Outro', verified: true }
        ]);
        const coverage = await skipService.getShowCoverage('tt0137523', []);
        expect(coverage).toEqual({ episodesWithSkips: 1, episodesTracked: 1, seasonsCovered: 0 });
    });

    test('no segments and no catalog keys is all zeros', async () => {
        skipRepository.getSegmentsForShow.mockResolvedValue([]);
        const coverage = await skipService.getShowCoverage('tt0903747', []);
        expect(coverage).toEqual({ episodesWithSkips: 0, episodesTracked: 0, seasonsCovered: 0 });
    });

    test('catalog keys alone still count as tracked across their seasons', async () => {
        skipRepository.getSegmentsForShow.mockResolvedValue([]);
        const coverage = await skipService.getShowCoverage('tt0903747', ['1:1', '1:2', '4:1']);
        expect(coverage).toEqual({ episodesWithSkips: 0, episodesTracked: 3, seasonsCovered: 2 });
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
