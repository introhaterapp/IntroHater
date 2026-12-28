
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
describe('MAL mapping gate (AniSkip cross-mapping fix)', () => {
    let skipService;
    let cacheRepository;
    let axios;

    const loadService = async () => {
        jest.resetModules();
        cacheRepository = require('../../src/repositories/cache.repository');
        axios = require('axios');
        return require('../../src/services/skip-service');
    };

    beforeEach(async () => {
        jest.clearAllMocks();
        skipService = await loadService();
    });

    const notFound = async () => {
        const err = new Error('not found');
        err.response = { status: 404 };
        throw err;
    };

    // Wires the axios mock for one fallback chain: IntroLookup and
    // MediaLookup miss (404), Cinemeta answers with the given meta,
    // Jikan with the given entries, AniSkip with one OP interval.
    const wireChain = ({ meta, jikanEntries }) => {
        axios.get.mockImplementation(async (url) => {
            if (url.includes('/intro?') || url.includes('/media?')) return notFound();
            if (url.includes('v3-cinemeta.strem.io')) return { data: { meta } };
            if (url.includes('api.jikan.moe')) return { data: { data: jikanEntries } };
            if (url.includes('api.aniskip.com')) {
                return {
                    data: {
                        found: true,
                        results: [{ skipType: 'op', interval: { startTime: 95.5, endTime: 185.5 } }]
                    }
                };
            }
            return notFound();
        });
    };

    const calledUrls = () => axios.get.mock.calls.map(c => String(c[0]));

    itImpl('non-anime show: no Jikan or AniSkip call, negative mapping cached', async () => {
        wireChain({
            meta: { name: 'Tulsa King', genre: ['Action', 'Crime', 'Drama'], genres: ['Action', 'Crime', 'Drama'] },
            jikanEntries: [{ mal_id: 12345, title: 'Tulsa King', title_english: 'Tulsa King' }]
        });

        const result = await skipService.fetchFallbackSegments('tt16358384:4:11');
        expect(result).toEqual([]);
        const urls = calledUrls();
        expect(urls.some(u => u.includes('api.jikan.moe'))).toBe(false);
        expect(urls.some(u => u.includes('api.aniskip.com'))).toBe(false);
        expect(cacheRepository.setCache).toHaveBeenCalledWith('mal:tt16358384', null, expect.any(Number));
    });

    itImpl('animated show with no title match: Jikan consulted, AniSkip never called', async () => {
        wireChain({
            meta: { name: 'Some Anime', genre: ['Animation', 'Action'], genres: ['Animation', 'Action'] },
            jikanEntries: [{ mal_id: 555, title: 'Totally Different', title_english: 'Unrelated Show' }]
        });

        const result = await skipService.fetchFallbackSegments('tt9999999:1:1');
        expect(result).toEqual([]);
        const urls = calledUrls();
        expect(urls.some(u => u.includes('api.jikan.moe'))).toBe(true);
        expect(urls.some(u => u.includes('api.aniskip.com'))).toBe(false);
        expect(cacheRepository.setCache).toHaveBeenCalledWith('mal:tt9999999', null, expect.any(Number));
    });

    itImpl('genuine anime: a later exact title match wins over the first search hit', async () => {
        wireChain({
            meta: { name: 'Bleach', genre: ['Animation', 'Action', 'Adventure'], genres: ['Animation', 'Action', 'Adventure'] },
            jikanEntries: [
                { mal_id: 999, title: 'Bleach: The Movie', title_english: null },
                { mal_id: 269, title: 'Bleach', title_english: 'Bleach' }
            ]
        });

        const result = await skipService.fetchFallbackSegments('tt0434665:1:1');
        expect(result.length).toBe(1);
        expect(result[0].label).toBe('Intro');
        expect(result[0].start).toBe(95.5);
        expect(result[0].end).toBe(185.5);
        const urls = calledUrls();
        expect(urls.some(u => u.includes('api.aniskip.com/v2/skip-times/269/1'))).toBe(true);
        expect(cacheRepository.setCache).toHaveBeenCalledWith('mal:tt0434665', 269);
    });
});
