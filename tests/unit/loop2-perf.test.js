// Loop 2 (performance) — the read cache in skip-service: repeat reads
// are served from memory, writes invalidate, callers can't mutate the
// cached copy.

jest.mock('axios');
jest.mock('../../src/repositories/skip.repository', () => ({
    ensureInit: jest.fn().mockResolvedValue(),
    findByFullId: jest.fn().mockResolvedValue(null),
    findBySeriesId: jest.fn().mockResolvedValue([]),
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

describe('Loop 2 — read cache', () => {
    let skipService;
    let skipRepository;

    const loadService = () => {
        jest.resetModules();
        skipRepository = require('../../src/repositories/skip.repository');
        return require('../../src/services/skip-service');
    };

    beforeEach(() => {
        jest.clearAllMocks();
        skipService = loadService();
        skipRepository.findByFullId.mockImplementation(async (fullId) => {
            if (fullId === 'tt0903747:1:1') {
                return { fullId, segments: [{ start: 100, end: 190, label: 'Intro', verified: true, source: 'external-source-b' }] };
            }
            return null;
        });
    });

    it('serves a repeat read from memory (repository hit once)', async () => {
        const first = await skipService.getSegments('tt0903747:1:1');
        expect(first).toHaveLength(1);
        const callsAfterFirst = skipRepository.findByFullId.mock.calls.length;
        expect(callsAfterFirst).toBeGreaterThan(0);

        const second = await skipService.getSegments('tt0903747:1:1');
        expect(second).toEqual(first);
        expect(skipRepository.findByFullId.mock.calls.length).toBe(callsAfterFirst);
    });

    it('caches empty results too (miss polling is the hot path)', async () => {
        const first = await skipService.getSegments('tt0000000:1:1');
        expect(first).toEqual([]);
        const calls = skipRepository.findByFullId.mock.calls.length;
        await skipService.getSegments('tt0000000:1:1');
        expect(skipRepository.findByFullId.mock.calls.length).toBe(calls);
    });

    it('a write invalidates the cached read', async () => {
        await skipService.getSegments('tt0903747:1:1');
        const callsBefore = skipRepository.findByFullId.mock.calls.length;

        skipRepository.findOne.mockResolvedValue({
            fullId: 'tt0903747:1:1',
            segments: [{ start: 100, end: 190, label: 'Intro', verified: true, source: 'external-source-b' }]
        });
        const added = await skipService.addSkipSegment('tt0903747:1:1', 300, 360, 'Credits', 'someone');
        expect(added).not.toBeNull();

        await skipService.getSegments('tt0903747:1:1');
        expect(skipRepository.findByFullId.mock.calls.length).toBeGreaterThan(callsBefore);
    });

    it('callers cannot mutate the cached copy', async () => {
        const first = await skipService.getSegments('tt0903747:1:1');
        first[0].start = -999;
        first.push({ start: 0, end: 1, label: 'Intro' });
        const second = await skipService.getSegments('tt0903747:1:1');
        expect(second).toHaveLength(1);
        expect(second[0].start).toBe(100);
    });
});
