// Loop 1 fixes inside skip-service: F4 (IoU duplicates, series-scope
// tombstones) and F15 (transient upstream errors are not cached).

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

const fs = require('fs');
const path = require('path');
// The F15 tests drive the upstream fallback chain, which lives in the
// private fallback module (src/services/private/fallback.impl.js),
// not part of the public repository. They run where the module is
// present; in public CI they are skipped and the skip shows in the
// suite output.
const FALLBACK_IMPL_PRESENT = fs.existsSync(path.join(__dirname, '../../src/services/private/fallback.impl.js'));
const itImpl = FALLBACK_IMPL_PRESENT ? it : it.skip;

describe('Loop 1 — skip-service fixes', () => {
    let skipService;
    let skipRepository;
    let cacheRepository;
    let axios;

    const loadService = () => {
        jest.resetModules();
        axios = require('axios');
        skipRepository = require('../../src/repositories/skip.repository');
        cacheRepository = require('../../src/repositories/cache.repository');
        return require('../../src/services/skip-service');
    };

    beforeEach(() => {
        jest.clearAllMocks();
        process.env.SOFT_DELETE_V2 = 'true';
        process.env.VALIDATION_V2 = 'true';
        skipService = loadService();
        skipRepository.findOne.mockResolvedValue(null);
        skipRepository.findByFullId.mockResolvedValue(null);
        cacheRepository.getCacheEntry.mockResolvedValue(null);
    });

    afterEach(() => {
        delete process.env.SOFT_DELETE_V2;
        delete process.env.VALIDATION_V2;
        delete process.env.FALLBACK_ON_READ;
    });

    describe('F4 — IoU duplicate detection', () => {
        it('blocks a jittered copy of a live segment (was: ±1s check)', async () => {
            skipRepository.findOne.mockResolvedValue({
                fullId: 'tt0903747:1:1',
                segments: [{ start: 10, end: 90, label: 'Intro', verified: true }]
            });
            const res = await skipService.addSkipSegment('tt0903747:1:1', 11.5, 91.5, 'Intro', 'someone');
            expect(res).toBeNull();
            expect(skipRepository.addSegment).not.toHaveBeenCalled();
        });

        it('allows a different label at the same timings (classes stay separate)', async () => {
            skipRepository.findOne.mockResolvedValue({
                fullId: 'tt0903747:1:1',
                segments: [{ start: 10, end: 90, label: 'Intro', verified: true }]
            });
            const res = await skipService.addSkipSegment('tt0903747:1:1', 10, 90, 'Recap', 'someone');
            expect(res).not.toBeNull();
            expect(skipRepository.addSegment).toHaveBeenCalled();
        });

        it('allows a genuinely different segment of the same label', async () => {
            skipRepository.findOne.mockResolvedValue({
                fullId: 'tt0903747:1:1',
                segments: [{ start: 10, end: 90, label: 'Intro', verified: true }]
            });
            const res = await skipService.addSkipSegment('tt0903747:1:1', 200, 260, 'Intro', 'someone');
            expect(res).not.toBeNull();
        });
    });

    describe('F4 — series-scope tombstones', () => {
        const tombstoneDoc = {
            fullId: 'tt0903747',
            segments: [{ start: 10, end: 90, label: 'Intro', verified: true, deletedAt: '2026-12-01T00:00:00.000Z' }]
        };

        it('blocks a fallback import into an episode when the SERIES doc holds the tombstone', async () => {
            skipRepository.findOne.mockImplementation(async ({ fullId }) =>
                fullId === 'tt0903747' ? tombstoneDoc : null);
            const res = await skipService.addSkipSegment('tt0903747:1:1', 12, 93, 'Intro', 'external-source-b', false, { origin: 'fallback' });
            expect(res).toBeNull();
            expect(skipRepository.addSegment).not.toHaveBeenCalled();
        });

        it('blocks a jittered fallback re-import past the old ±2s tolerance', async () => {
            skipRepository.findOne.mockImplementation(async ({ fullId }) =>
                fullId === 'tt0903747' ? tombstoneDoc : null);
            const res = await skipService.addSkipSegment('tt0903747:1:1', 13.5, 94, 'Intro', 'external-source-b', false, { origin: 'fallback' });
            expect(res).toBeNull();
        });

        it('never tombstone-blocks a human re-submission', async () => {
            skipRepository.findOne.mockImplementation(async ({ fullId }) =>
                fullId === 'tt0903747' ? tombstoneDoc : null);
            const res = await skipService.addSkipSegment('tt0903747:1:1', 12, 93, 'Intro', 'a-human');
            expect(res).not.toBeNull();
            expect(skipRepository.addSegment).toHaveBeenCalled();
        });
    });

    describe('F15 — transient upstream errors are not cached', () => {
        beforeEach(() => {
            process.env.FALLBACK_ON_READ = 'true';
            skipRepository.findByFullId.mockResolvedValue(null);
        });

        itImpl('a 503 from IntroLookup writes no negative cache entry; a later success is served', async () => {
            axios.get
                .mockRejectedValueOnce(Object.assign(new Error('Service Unavailable'), { response: { status: 503 } }))
                .mockRejectedValue(new Error('no media'));
            const first = await skipService.getSegmentsWithFallback('tt1234567:1:1');
            expect(first).toEqual([]);
            const introNullWrites = cacheRepository.setCache.mock.calls
                .filter(c => String(c[0]).startsWith('intro-lookup:') && c[1] === null);
            expect(introNullWrites).toHaveLength(0);

            jest.clearAllMocks();
            cacheRepository.getCacheEntry.mockResolvedValue(null);
            // The episode doc exists only once the import writes it.
            // (Argument-keyed, not call-sequenced: the Loop 2 read
            // cache legitimately changes how many repository reads a
            // flow makes.)
            let imported = false;
            skipRepository.addSegment.mockImplementation(async () => { imported = true; return {}; });
            skipRepository.findByFullId.mockImplementation(async (fullId) => {
                if (imported && fullId === 'tt1234567:1:1') {
                    return {
                        fullId,
                        segments: [{ start: 5, end: 85, label: 'Intro', source: 'external-source-b', verified: true }]
                    };
                }
                return null;
            });
            axios.get.mockImplementation(async (url) => {
                if (url.includes('/intro?')) return { data: { start_sec: 5, end_sec: 85 } };
                throw new Error('no media');
            });
            const second = await skipService.getSegmentsWithFallback('tt1234567:1:1');
            expect(second).toHaveLength(1);
            expect(second[0].start).toBe(5);
        });

        itImpl('a 404 from IntroLookup IS cached as a miss (with a TTL)', async () => {
            axios.get.mockRejectedValue(Object.assign(new Error('Not Found'), { response: { status: 404 } }));
            const res = await skipService.getSegmentsWithFallback('tt1234567:1:1');
            expect(res).toEqual([]);
            const introNullWrites = cacheRepository.setCache.mock.calls
                .filter(c => String(c[0]).startsWith('intro-lookup:') && c[1] === null);
            expect(introNullWrites.length).toBeGreaterThan(0);
            expect(typeof introNullWrites[0][2]).toBe('number');
        });
    });

    describe('F11 residual — getSkipSegment prefers a verified intro', () => {
        it('picks the verified segment over an earlier unverified one', async () => {
            skipRepository.findByFullId.mockResolvedValue({
                fullId: 'tt0903747:1:1',
                segments: [
                    { start: 0, end: 30, label: 'Intro', verified: false, source: 'someone' },
                    { start: 100, end: 190, label: 'Intro', verified: true, source: 'external-source-b' }
                ]
            });
            const res = await skipService.getSkipSegment('tt0903747:1:1');
            expect(res.start).toBe(100);
            expect(res.end).toBe(190);
        });
    });
});

describe('Loop 6 — reportSegment reporter dedupe (F2)', () => {
    let skipService;
    let skipRepository;
    beforeAll(() => {
        skipService = require('../../src/services/skip-service');
        skipRepository = require('../../src/repositories/skip.repository');
    });
    beforeEach(() => { jest.clearAllMocks(); });

    test('the same reporter reporting twice counts once', async () => {
        const doc = { fullId: 'tt9:1:1', segments: [{ start: 1, end: 9, label: 'Intro' }] };
        skipRepository.findByFullId.mockResolvedValue(doc);
        await skipService.reportSegment('tt9:1:1', 0, 'rd:same');
        await skipService.reportSegment('tt9:1:1', 0, 'rd:same');
        expect(doc.segments[0].reportCount).toBe(1);
        expect(doc.segments[0].reports).toHaveLength(1);
    });

    test('distinct reporters add up; legacy counts are preserved as a base', async () => {
        const doc = { fullId: 'tt9:1:2', segments: [{ start: 1, end: 9, label: 'Intro', reportCount: 4 }] };
        skipRepository.findByFullId.mockResolvedValue(doc);
        await skipService.reportSegment('tt9:1:2', 0, 'rd:a');
        await skipService.reportSegment('tt9:1:2', 0, 'rd:b');
        expect(doc.segments[0].reportsBase).toBe(4);
        expect(doc.segments[0].reportCount).toBe(6);
    });
});
