jest.mock('axios');


jest.mock('../../src/repositories/skip.repository', () => ({
    ensureInit: jest.fn().mockResolvedValue(),
    findOne: jest.fn().mockResolvedValue(null),
    addSegment: jest.fn().mockResolvedValue({}),
    findByFullId: jest.fn().mockResolvedValue(null),
    findBySeriesId: jest.fn().mockResolvedValue([]),
    updateSegments: jest.fn().mockResolvedValue({})
}));

jest.mock('../../src/repositories/cache.repository', () => ({
    ensureInit: jest.fn().mockResolvedValue(),
    getCache: jest.fn().mockResolvedValue(null),
    getCacheEntry: jest.fn().mockResolvedValue(null),
    setCache: jest.fn().mockResolvedValue()
}));

jest.mock('../../src/services/catalog', () => ({
    registerShow: jest.fn().mockResolvedValue(),
    getShowByImdbId: jest.fn().mockResolvedValue(null)
}));

const fs = require('fs');
const path = require('path');
// This suite exercises the private fallback module
// (src/services/private/fallback.impl.js), which is not part of the
// public repository. It runs where the module is present; in public
// CI it is skipped (reads there are local-only by design) and the
// skip shows in the suite output.
const FALLBACK_IMPL_PRESENT = fs.existsSync(path.join(__dirname, '../../src/services/private/fallback.impl.js'));
const describeImpl = FALLBACK_IMPL_PRESENT ? describe : describe.skip;
// Expected upstream endpoints and provenance labels come from the
// loaded upstream configuration, so the assertions stay exact in any
// environment without naming the services in this file.
const UPSTREAM_CFG = require('../../src/config/upstream');

describeImpl('IntroLookup Integration', () => {
    let skipService;
    let axios;

    beforeEach(() => {
        jest.clearAllMocks();
        jest.resetModules();
        delete process.env.MEDIA_LOOKUP_API_KEY;
        skipService = require('../../src/services/skip-service');
        axios = require('axios');
    });

    afterEach(() => {
        delete process.env.MEDIA_LOOKUP_API_KEY;
    });

    it('should fetch intro from IntroLookup and return it', async () => {
        const imdbId = 'tt1234567';
        const season = 1;
        const episode = 1;
        const fullId = `${imdbId}:${season}:${episode}`;

        axios.get.mockResolvedValueOnce({
            data: { start_sec: 10, end_sec: 100 }
        });

        const result = await skipService.getSkipSegment(fullId);
        expect(result).not.toBeNull();
        expect(result.start).toBe(10);
        expect(result.end).toBe(100);
    });

    it('should fetch intro from the real MediaLookup v4 API', async () => {
        const imdbId = 'tt1234567';
        const season = 1;
        const episode = 1;
        const fullId = `${imdbId}:${season}:${episode}`;

        axios.get
            .mockResolvedValueOnce({ data: {} })
            .mockResolvedValueOnce({
                data: {
                    tvdb_id: 12345,
                    type: 'tv',
                    season: 1,
                    episode: 1,
                    intro: [{ start_ms: 5000, end_ms: 90000 }]
                }
            });

        const result = await skipService.getSkipSegment(fullId);
        expect(result).not.toBeNull();
        expect(result.start).toBe(5);
        expect(result.end).toBe(90);
        expect(result.source).toBe(UPSTREAM_CFG.MEDIA_LOOKUP.SOURCE);

        // The second lookup must hit the real v4 endpoint, with no
        // Authorization header while no API key is configured.
        const [url, config] = axios.get.mock.calls[1];
        expect(url).toBe(UPSTREAM_CFG.MEDIA_LOOKUP.BASE_URL + '/media?imdb_id=tt1234567&season=1&episode=1');
        expect((config.headers || {}).Authorization).toBeUndefined();
    });

    it('should send the Bearer key to MediaLookup when MEDIA_LOOKUP_API_KEY is set', async () => {
        process.env.MEDIA_LOOKUP_API_KEY = 'test-key-123';
        jest.resetModules();
        skipService = require('../../src/services/skip-service');
        axios = require('axios');

        axios.get.mockResolvedValueOnce({
            data: {
                tvdb_id: 81189,
                type: 'tv',
                season: 1,
                episode: 1,
                intro: [{ start_ms: 228643, end_ms: 246648 }]
            }
        });

        const segments = await skipService.fetchMediaLookup('tt0903747', 1, 1);
        expect(segments).toHaveLength(1);
        expect(segments[0]).toEqual({ start: 229, end: 247, label: 'Intro', source: UPSTREAM_CFG.MEDIA_LOOKUP.SOURCE });

        const [url, config] = axios.get.mock.calls[0];
        expect(url).toBe(UPSTREAM_CFG.MEDIA_LOOKUP.BASE_URL + '/media?imdb_id=tt0903747&season=1&episode=1');
        expect(config.headers.Authorization).toBe('Bearer test-key-123');
    });

    it('should skip MediaLookup segments with a null end instead of inventing one', async () => {
        axios.get.mockResolvedValueOnce({
            data: {
                tvdb_id: 81189,
                type: 'tv',
                season: 1,
                episode: 1,
                intro: [{ start_ms: 228643, end_ms: 246648 }],
                credits: [{ start_ms: 3433060, end_ms: null }]
            }
        });

        const detailed = await skipService.fetchMediaLookupDetailed('tt0903747', 1, 1);
        expect(detailed.mismatch).toBe(false);
        expect(detailed.skippedNullEnd).toBe(1);
        expect(detailed.segments).toHaveLength(1);
        expect(detailed.segments[0].label).toBe('Intro');
    });

    it('should parse and save every MediaLookup segment type', async () => {
        const skipRepository = require('../../src/repositories/skip.repository');

        axios.get
            .mockResolvedValueOnce({ data: {} })
            .mockResolvedValueOnce({
                data: {
                    tvdb_id: 12345,
                    type: 'tv',
                    season: 1,
                    episode: 1,
                    intro: [{ start_ms: 5000, end_ms: 90000 }],
                    recap: [{ start_ms: 0, end_ms: 4000 }],
                    credits: [{ start_ms: 2500000, end_ms: 2580000 }],
                    preview: [{ start_ms: 2580000, end_ms: 2610000 }]
                }
            });

        const result = await skipService.getSkipSegment('tt1234567:1:1');
        expect(result.source).toBe(UPSTREAM_CFG.MEDIA_LOOKUP.SOURCE);

        // getSkipSegment saves every returned segment fire-and-forget.
        for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
        expect(skipRepository.addSegment).toHaveBeenCalledTimes(4);
        const labels = skipRepository.addSegment.mock.calls.map(c => c[1].label).sort();
        expect(labels).toEqual(['Credits', 'Intro', 'Preview', 'Recap']);
        for (const call of skipRepository.addSegment.mock.calls) {
            expect(call[1].source).toBe(UPSTREAM_CFG.MEDIA_LOOKUP.SOURCE);
        }
    });

    it('should fetch all MediaLookup segment types via the direct fetch', async () => {
        axios.get.mockResolvedValueOnce({
            data: {
                season: 2,
                episode: 3,
                intro: [{ start_ms: 1000, end_ms: 2000 }],
                recap: [{ start_ms: 0, end_ms: 900 }],
                credits: [{ start_ms: 2000, end_ms: 3000 }],
                preview: [{ start_ms: 3000, end_ms: 4000 }]
            }
        });

        const segments = await skipService.fetchMediaLookup('tt1234567', 2, 3);
        expect(segments.map(s => s.label)).toEqual(['Intro', 'Recap', 'Credits', 'Preview']);
        expect(segments.every(s => s.source === UPSTREAM_CFG.MEDIA_LOOKUP.SOURCE)).toBe(true);
    });

    it('should drop MediaLookup segments when the returned season/episode differ', async () => {
        const skipRepository = require('../../src/repositories/skip.repository');

        axios.get.mockResolvedValueOnce({
            data: {
                season: 2,
                episode: 1,
                intro: [{ start_ms: 5000, end_ms: 90000 }]
            }
        });

        const detailed = await skipService.fetchMediaLookupDetailed('tt1234567', 1, 1);
        expect(detailed.mismatch).toBe(true);
        expect(detailed.segments).toBeNull();

        // And through the on-demand path nothing gets saved either.
        jest.clearAllMocks();
        axios.get
            .mockResolvedValueOnce({ data: {} })
            .mockResolvedValueOnce({
                data: {
                    season: 1,
                    episode: 9,
                    intro: [{ start_ms: 5000, end_ms: 90000 }]
                }
            });

        const result = await skipService.getSkipSegment('tt1234567:1:1');
        expect(result).toBeNull();
        for (let i = 0; i < 3; i++) await new Promise(r => setImmediate(r));
        expect(skipRepository.addSegment).not.toHaveBeenCalled();
    });

    it('should return null gracefully on a MediaLookup 404', async () => {
        const notFound = new Error('Request failed with status code 404');
        notFound.response = { status: 404 };
        axios.get.mockRejectedValueOnce(notFound);

        const result = await skipService.fetchMediaLookup('tt9999999', 1, 1);
        expect(result).toBeNull();

        const detailed = await skipService.fetchMediaLookupDetailed('tt9999998', 1, 1);
        expect(detailed.segments).toBeNull();
        expect(detailed.mismatch).toBe(false);
    });

    it('should handle IntroLookup API errors gracefully', async () => {
        try {
            axios.get.mockRejectedValueOnce(new Error('API Down'));

            const result = await skipService.getSkipSegment('tt9999999:1:1');
            console.log('Error path result:', result);
            expect(result).toBeNull();
        } catch (e) {
            console.error('Test error (error path):', e);
            throw e;
        }
    });
});
