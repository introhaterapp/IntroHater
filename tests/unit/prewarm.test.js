// Boot-time prewarm (services/prewarm): the top set comes from
// the largest completed segment summaries, supplemented by the
// catalog's episode-count ranking; each show gets the episodes
// route's own cold path run in-process plus its per-season
// catalog slices warmed; a failing show never fails the pass.

jest.mock('../../src/utils/logger', () => ({
    server: { info: jest.fn(), warn: jest.fn() }
}));

const mockSummaryRepository = { getLargestSummaries: jest.fn() };
jest.mock('../../src/repositories/segment-summary.repository', () => mockSummaryRepository);

const mockCatalogRepository = { getLargestShows: jest.fn() };
jest.mock('../../src/repositories/catalog.repository', () => mockCatalogRepository);

const mockCatalogService = {
    getShowMetaByImdbId: jest.fn(),
    getShowSeasonByImdbId: jest.fn()
};
jest.mock('../../src/services/catalog', () => mockCatalogService);

const mockSkipService = { getShowSegmentSummary: jest.fn() };
jest.mock('../../src/services/skip-service', () => mockSkipService);

const mockV1Router = { warmShowEpisodesCache: jest.fn() };
jest.mock('../../src/routes/v1', () => mockV1Router);

const { prewarmTopShows, topShowIds } = require('../../src/services/prewarm');

beforeEach(() => {
    jest.clearAllMocks();
    mockSummaryRepository.getLargestSummaries.mockResolvedValue([]);
    mockCatalogRepository.getLargestShows.mockResolvedValue([]);
    mockCatalogService.getShowMetaByImdbId.mockResolvedValue(null);
    mockCatalogService.getShowSeasonByImdbId.mockResolvedValue(null);
    mockSkipService.getShowSegmentSummary.mockResolvedValue(null);
    mockV1Router.warmShowEpisodesCache.mockResolvedValue(true);
});

describe('topShowIds', () => {
    it('ranks summaries first and does not consult the catalog when they fill the cap', async () => {
        mockSummaryRepository.getLargestSummaries.mockResolvedValue([
            { imdbId: 'tt0000002', episodeCount: 900 },
            { imdbId: 'tt0000001', episodeCount: 800 }
        ]);
        const ids = await topShowIds(2);
        expect(ids).toEqual(['tt0000002', 'tt0000001']);
        expect(mockCatalogRepository.getLargestShows).not.toHaveBeenCalled();
    });

    it('supplements from the catalog ranking, deduped, when summaries fall short', async () => {
        mockSummaryRepository.getLargestSummaries.mockResolvedValue([
            { imdbId: 'tt0000002', episodeCount: 900 }
        ]);
        mockCatalogRepository.getLargestShows.mockResolvedValue([
            { imdbId: 'tt0000002', episodeCount: 900 },
            { imdbId: 'tt0000003', episodeCount: 700 },
            { imdbId: 'tt0000004', episodeCount: 600 }
        ]);
        const ids = await topShowIds(3);
        expect(ids).toEqual(['tt0000002', 'tt0000003', 'tt0000004']);
    });

    it('survives a failing summaries read by using the catalog ranking alone', async () => {
        mockSummaryRepository.getLargestSummaries.mockRejectedValue(new Error('db down'));
        mockCatalogRepository.getLargestShows.mockResolvedValue([
            { imdbId: 'tt0000001', episodeCount: 10 }
        ]);
        await expect(topShowIds(5)).resolves.toEqual(['tt0000001']);
    });
});

describe('prewarmTopShows', () => {
    it('warms the episodes cache path and every season slice for each top show', async () => {
        mockSummaryRepository.getLargestSummaries.mockResolvedValue([
            { imdbId: 'tt0000001', episodeCount: 100 },
            { imdbId: 'tt0000002', episodeCount: 90 }
        ]);
        mockSkipService.getShowSegmentSummary.mockImplementation(async (imdbId) => {
            if (imdbId === 'tt0000001') {
                return { complete: true, episodes: { '1:1': {}, '1:2': {}, '2:1': {}, '0:1': {} } };
            }
            return { complete: true, episodes: { '3:1': {} } };
        });
        const result = await prewarmTopShows({ limit: 2, delayMs: 0 });
        expect(result).toEqual({ warmed: 2, failed: 0 });
        expect(mockV1Router.warmShowEpisodesCache).toHaveBeenCalledWith('tt0000001');
        expect(mockV1Router.warmShowEpisodesCache).toHaveBeenCalledWith('tt0000002');
        // Seasons sorted, season 0 included, one slice read each.
        const slicesForShow1 = mockCatalogService.getShowSeasonByImdbId.mock.calls
            .filter(c => c[0] === 'tt0000001').map(c => c[1]);
        expect(slicesForShow1).toEqual([0, 1, 2]);
        expect(mockCatalogService.getShowSeasonByImdbId).toHaveBeenCalledWith('tt0000002', 3);
    });

    it('derives seasons from the catalog metadata when a show has no summary', async () => {
        mockSummaryRepository.getLargestSummaries.mockResolvedValue([]);
        mockCatalogRepository.getLargestShows.mockResolvedValue([
            { imdbId: 'tt0000005', episodeCount: 40 }
        ]);
        mockSkipService.getShowSegmentSummary.mockResolvedValue(null);
        mockCatalogService.getShowMetaByImdbId.mockResolvedValue({
            imdbId: 'tt0000005',
            episodes: { '1:1': {}, '4:2': {} }
        });
        const result = await prewarmTopShows({ limit: 1, delayMs: 0 });
        expect(result).toEqual({ warmed: 1, failed: 0 });
        expect(mockCatalogService.getShowSeasonByImdbId).toHaveBeenCalledWith('tt0000005', 1);
        expect(mockCatalogService.getShowSeasonByImdbId).toHaveBeenCalledWith('tt0000005', 4);
    });

    it('counts a failing show and still completes the pass', async () => {
        mockSummaryRepository.getLargestSummaries.mockResolvedValue([
            { imdbId: 'tt0000001', episodeCount: 100 },
            { imdbId: 'tt0000002', episodeCount: 90 }
        ]);
        mockV1Router.warmShowEpisodesCache.mockImplementation(async (imdbId) => {
            if (imdbId === 'tt0000001') throw new Error('build failed');
            return true;
        });
        mockSkipService.getShowSegmentSummary.mockResolvedValue({ complete: true, episodes: {} });
        const result = await prewarmTopShows({ limit: 2, delayMs: 0 });
        expect(result).toEqual({ warmed: 1, failed: 1 });
    });

    it('never rejects, even when the top-set read fails outright', async () => {
        mockSummaryRepository.getLargestSummaries.mockRejectedValue(new Error('db down'));
        mockCatalogRepository.getLargestShows.mockRejectedValue(new Error('db down'));
        await expect(prewarmTopShows({ limit: 3, delayMs: 0 })).resolves.toEqual({ warmed: 0, failed: 0 });
    });
});
