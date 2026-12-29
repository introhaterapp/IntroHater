// Segment summary service behavior: the full build folds the
// live rows into a complete summary doc, reads only serve
// complete docs, and the per-episode refresh that the
// repository write hook drives refolds just the written
// episode. Repositories are mocked (the fallback-on-read
// pattern); the fold itself is the real util.

jest.mock('axios');
jest.mock('../../src/repositories/skip.repository', () => ({
    ensureInit: jest.fn().mockResolvedValue(),
    findByFullId: jest.fn().mockResolvedValue(null),
    findBySeriesId: jest.fn().mockResolvedValue([]),
    getShowSegmentRows: jest.fn().mockResolvedValue([]),
    getRecentSegments: jest.fn().mockResolvedValue([]),
    getContributorBreakdown: jest.fn().mockResolvedValue([]),
    getGlobalStats: jest.fn().mockResolvedValue([{ total: 0 }]),
    addSegment: jest.fn().mockResolvedValue({}),
    updateSegments: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    findOne: jest.fn().mockResolvedValue(null),
    find: jest.fn().mockResolvedValue([])
}));
jest.mock('../../src/repositories/segment-summary.repository', () => ({
    findByImdbId: jest.fn().mockResolvedValue(null),
    upsertSummary: jest.fn().mockResolvedValue({}),
    setEpisode: jest.fn().mockResolvedValue({ matchedCount: 1 }),
    setSeriesSkip: jest.fn().mockResolvedValue({ matchedCount: 1 })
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

const skipService = require('../../src/services/skip-service');
const skipRepository = require('../../src/repositories/skip.repository');
const segmentSummaryRepository = require('../../src/repositories/segment-summary.repository');

const ROWS = [
    { videoId: 'tt0000001:1:1', label: 'Intro', start: 10, end: 100, votes: 2, verified: true, source: 'theintrodb' },
    { videoId: 'tt0000001:1:1', label: 'Intro', start: 12, end: 105, votes: 5, verified: true, source: 'theintrodb' },
    { videoId: 'tt0000001:1:2', label: 'Recap', start: 0, end: 30, votes: 1, verified: false, source: 'user' },
    { videoId: 'tt0000001', label: 'Intro', start: 0, end: 60, votes: 9, verified: true, source: 'user' }
];

describe('segment summary service', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        skipRepository.getShowSegmentRows.mockResolvedValue(ROWS);
        skipRepository.findByFullId.mockResolvedValue(null);
        segmentSummaryRepository.findByImdbId.mockResolvedValue(null);
    });

    it('registers the write hook on the skip repository at load', () => {
        expect(typeof skipRepository.onSegmentsWritten).toBe('function');
    });

    it('buildShowSegmentSummary folds the rows and upserts a complete doc', async () => {
        const summary = await skipService.buildShowSegmentSummary('tt0000001');
        expect(summary.complete).toBe(true);
        expect(summary.version).toBe(1);
        expect(summary.hasSeriesSkip).toBe(false);
        // The bare doc's rows never become an episode entry.
        expect(Object.keys(summary.episodes).sort()).toEqual(['1:1', '1:2']);
        expect(summary.episodes['1:1'].Intro).toEqual({
            verified: true, community: false, serving: { start: 12, end: 105, votes: 5 }
        });
        expect(summary.episodes['1:2'].Recap).toEqual({ verified: false, community: true });
        expect(segmentSummaryRepository.upsertSummary).toHaveBeenCalledWith('tt0000001', summary);
    });

    it('buildShowSegmentSummary keys season 0 (specials) episodes as "0:n", never "null:n"', async () => {
        skipRepository.getShowSegmentRows.mockResolvedValue([
            { videoId: 'tt0000001:0:1', label: 'Intro', start: 0, end: 100, votes: 1, verified: true, source: 'theintrodb' },
            { videoId: 'tt0000001:1:1', label: 'Intro', start: 10, end: 100, votes: 2, verified: true, source: 'theintrodb' }
        ]);
        const summary = await skipService.buildShowSegmentSummary('tt0000001');
        expect(Object.keys(summary.episodes).sort()).toEqual(['0:1', '1:1']);
        expect(summary.episodes['0:1'].Intro.serving).toEqual({ start: 0, end: 100, votes: 1 });
    });

    it('buildShowSegmentSummary reads the bare doc raw for the series-skip flag', async () => {
        skipRepository.findByFullId.mockResolvedValue({
            fullId: 'tt0000001',
            segments: [{ start: 0, end: 60, label: 'Intro', seriesSkip: true, held: true }]
        });
        const summary = await skipService.buildShowSegmentSummary('tt0000001');
        // Held or not, getSegments serves series skips unfiltered,
        // so the flag is set.
        expect(summary.hasSeriesSkip).toBe(true);
    });

    it('getShowSegmentSummary serves only complete docs', async () => {
        segmentSummaryRepository.findByImdbId.mockResolvedValue({ imdbId: 'tt0000001', complete: true, episodes: {} });
        await expect(skipService.getShowSegmentSummary('tt0000001')).resolves.toMatchObject({ complete: true });
        segmentSummaryRepository.findByImdbId.mockResolvedValue({ imdbId: 'tt0000001', episodes: {} });
        await expect(skipService.getShowSegmentSummary('tt0000001')).resolves.toBeNull();
        segmentSummaryRepository.findByImdbId.mockResolvedValue(null);
        await expect(skipService.getShowSegmentSummary('tt0000001')).resolves.toBeNull();
    });

    it('refreshShowSegmentSummary refolds just the written episode', async () => {
        skipRepository.findByFullId.mockResolvedValue({
            fullId: 'tt0000001:1:1',
            segments: [
                { label: 'Intro', start: 12, end: 105, votes: 5, verified: true, source: 'theintrodb' },
                { label: 'Recap', start: 0, end: 30, votes: 0, verified: true, source: 'user', deletedAt: '2026-01-01T00:00:00.000Z' }
            ]
        });
        await skipService.refreshShowSegmentSummary('tt0000001:1:1');
        expect(segmentSummaryRepository.setEpisode).toHaveBeenCalledWith('tt0000001', '1:1', {
            Intro: { verified: true, community: false, serving: { start: 12, end: 105, votes: 5 } }
        });
        expect(segmentSummaryRepository.setSeriesSkip).not.toHaveBeenCalled();
    });

    it('refreshShowSegmentSummary keys season 0 episodes as "0:n"', async () => {
        skipRepository.findByFullId.mockResolvedValue({
            fullId: 'tt0000001:0:1',
            segments: [{ label: 'Intro', start: 0, end: 100, votes: 1, verified: true, source: 'theintrodb' }]
        });
        await skipService.refreshShowSegmentSummary('tt0000001:0:1');
        expect(segmentSummaryRepository.setEpisode).toHaveBeenCalledWith('tt0000001', '0:1', {
            Intro: { verified: true, community: false, serving: { start: 0, end: 100, votes: 1 } }
        });
    });

    it('refreshShowSegmentSummary on the bare doc refreshes only the series-skip flag', async () => {
        skipRepository.findByFullId.mockResolvedValue({
            fullId: 'tt0000001',
            segments: [{ start: 0, end: 60, label: 'Intro', seriesSkip: true }]
        });
        await skipService.refreshShowSegmentSummary('tt0000001');
        expect(segmentSummaryRepository.setSeriesSkip).toHaveBeenCalledWith('tt0000001', true);
        expect(segmentSummaryRepository.setEpisode).not.toHaveBeenCalled();
    });

    it('refreshShowSegmentSummary ignores non-IMDb families', async () => {
        await skipService.refreshShowSegmentSummary('kitsu:12345:3');
        expect(segmentSummaryRepository.setEpisode).not.toHaveBeenCalled();
        expect(segmentSummaryRepository.setSeriesSkip).not.toHaveBeenCalled();
    });
});
