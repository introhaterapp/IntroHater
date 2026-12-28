
jest.mock('axios');
jest.mock('../../src/repositories/skip.repository', () => ({
    ensureInit: jest.fn().mockResolvedValue(),
    findByFullId: jest.fn().mockResolvedValue(null),
    findBySeriesId: jest.fn().mockResolvedValue([]),
    getRecentSegments: jest.fn().mockResolvedValue([]),
    getContributorBreakdown: jest.fn().mockResolvedValue([]),
    getGlobalStats: jest.fn().mockResolvedValue([{ total: 0 }]),
    addSegment: jest.fn().mockResolvedValue({ start: 10, end: 95, label: 'Intro' }),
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

const fs = require('fs');
const path = require('path');
// The hydration tests drive the upstream fallback chain, which lives
// in the private fallback module
// (src/services/private/fallback.impl.js), not part of the public
// repository. They run where the module is present; in public CI
// they are skipped and the skip shows in the suite output.
const FALLBACK_IMPL_PRESENT = fs.existsSync(path.join(__dirname, '../../src/services/private/fallback.impl.js'));
const itImpl = FALLBACK_IMPL_PRESENT ? it : it.skip;

describe('Read-path fallback (FALLBACK_ON_READ)', () => {
    let skipService;
    let skipRepository;
    let cacheRepository;
    let axios;

    const loadService = async () => {
        jest.resetModules();
        skipRepository = require('../../src/repositories/skip.repository');
        cacheRepository = require('../../src/repositories/cache.repository');
        axios = require('axios');
        return require('../../src/services/skip-service');
    };

    beforeEach(async () => {
        jest.clearAllMocks();
        delete process.env.FALLBACK_ON_READ;
        skipService = await loadService();
    });

    afterEach(() => {
        delete process.env.FALLBACK_ON_READ;
    });

    it('flag off: a local miss returns empty and never calls a fallback source', async () => {
        const result = await skipService.getSegmentsWithFallback('tt1234567:1:1');
        expect(result).toEqual([]);
        expect(axios.get).not.toHaveBeenCalled();
    });

    it('flag on: a series-level ID never triggers the fallback chain', async () => {
        process.env.FALLBACK_ON_READ = 'true';
        const result = await skipService.getSegmentsWithFallback('tt1234567');
        expect(result).toEqual([]);
        expect(axios.get).not.toHaveBeenCalled();
    });

    it('flag on: a bare movie ID never triggers the fallback chain', async () => {
        process.env.FALLBACK_ON_READ = 'true';
        const result = await skipService.getSegmentsWithFallback('tt1234567:1');
        expect(result).toEqual([]);
        expect(axios.get).not.toHaveBeenCalled();
    });

    itImpl('flag on: an episode miss hydrates from IntroLookup and serves the stored set', async () => {
        process.env.FALLBACK_ON_READ = 'true';
        // First getSegments: episode doc and series doc both absent.
        // After that the episode doc exists (addSkipSegment also
        // re-reads it internally before the route-level re-read).
        skipRepository.findByFullId
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null)
            .mockResolvedValue({
                fullId: 'tt1234567:1:1',
                segments: [{ start: 10, end: 95, label: 'Intro', source: 'external-source-b', verified: true }]
            });

        axios.get.mockImplementation(async (url) => {
            if (url.includes('/intro?')) {
                return { data: { start_sec: 10, end_sec: 95 } };
            }
            if (url.includes('/media?')) {
                const err = new Error('not found');
                err.response = { status: 404 };
                throw err;
            }
            // Cinemeta name lookup for the MAL mapping: no name, no MAL id.
            return { data: {} };
        });

        const result = await skipService.getSegmentsWithFallback('tt1234567:1:1');
        expect(result.length).toBe(1);
        expect(result[0].start).toBe(10);
        expect(result[0].end).toBe(95);
        expect(skipRepository.addSegment).toHaveBeenCalled();
    });

    itImpl('a cached negative result is honored: no source is re-fetched', async () => {
        process.env.FALLBACK_ON_READ = 'true';
        cacheRepository.getCacheEntry.mockResolvedValue({ key: 'x', value: null });
        axios.get.mockRejectedValue(new Error('must not be called'));

        const result = await skipService.getSegmentsWithFallback('tt1234567:1:1');
        expect(result).toEqual([]);
        expect(axios.get).not.toHaveBeenCalled();
    });

    it('fetchFallbackSegments returns [] for non-episode IDs without any fetch', async () => {
        const result = await skipService.fetchFallbackSegments('tt1234567');
        expect(result).toEqual([]);
        expect(axios.get).not.toHaveBeenCalled();
    });
});
