// Duration capture (Phase 0 of the duration-matching spec): the
// sourceDuration intake validation, the observation bucketing rules,
// the capture flag gating, and the addSkipSegment storage behavior.
// Phase 0 changes no serving behavior; these tests pin the capture
// contract only.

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

const NOW = new Date('2026-12-23T00:00:00Z');

describe('duration-observations: validation and bucketing', () => {
    let obs;
    beforeEach(() => {
        jest.resetModules();
        obs = require('../../src/services/duration-observations');
    });

    test('validDuration accepts numbers and numeric strings in range', () => {
        expect(obs.validDuration(1800)).toBe(1800);
        expect(obs.validDuration('1800')).toBe(1800);
        expect(obs.validDuration(120)).toBe(120);
        expect(obs.validDuration(14400)).toBe(14400);
        expect(obs.validDuration(2543.5)).toBe(2543.5);
    });

    test('validDuration drops out-of-range and non-numeric values', () => {
        expect(obs.validDuration(119)).toBeNull();
        expect(obs.validDuration(14401)).toBeNull();
        expect(obs.validDuration(0)).toBeNull();
        expect(obs.validDuration('abc')).toBeNull();
        expect(obs.validDuration('')).toBeNull();
        expect(obs.validDuration(NaN)).toBeNull();
        expect(obs.validDuration(Infinity)).toBeNull();
        expect(obs.validDuration(null)).toBeNull();
        expect(obs.validDuration(undefined)).toBeNull();
        expect(obs.validDuration({})).toBeNull();
    });

    test('bucketKey rounds to the nearest 0.5 seconds', () => {
        expect(obs.bucketKey(1800.1)).toBe(1800);
        expect(obs.bucketKey(1800.24)).toBe(1800);
        expect(obs.bucketKey(1800.26)).toBe(1800.5);
        expect(obs.bucketKey(1800.4)).toBe(1800.5);
        expect(obs.bucketKey(2543)).toBe(2543);
    });

    test('applyObservation creates a first bucket', () => {
        const next = obs.applyObservation([], 1800.2, 'emby', NOW);
        expect(next).toHaveLength(1);
        expect(next[0]).toMatchObject({ duration: 1800, count: 1, sources: ['emby'] });
        expect(next[0].firstSeen).toBe(NOW);
        expect(next[0].lastSeen).toBe(NOW);
    });

    test('applyObservation increments an existing bucket and dedupes sources', () => {
        const buckets = [{ duration: 1800, count: 3, firstSeen: NOW, lastSeen: NOW, sources: ['emby'] }];
        const once = obs.applyObservation(buckets, 1800.1, 'jellyfin', NOW);
        expect(once[0].count).toBe(4);
        expect(once[0].sources).toEqual(['emby', 'jellyfin']);
        const twice = obs.applyObservation(once, 1799.9, 'jellyfin', NOW);
        expect(twice[0].count).toBe(5);
        expect(twice[0].sources).toEqual(['emby', 'jellyfin']);
        // input not mutated
        expect(buckets[0].count).toBe(3);
    });

    test('applyObservation enforces the 24 bucket cap', () => {
        const buckets = Array.from({ length: 24 }, (_, i) => ({
            duration: 1000 + i * 100, count: 1, firstSeen: NOW, lastSeen: NOW, sources: ['mpv']
        }));
        // A far-away new duration is dropped at the cap.
        expect(obs.applyObservation(buckets, 5000, 'mpv', NOW)).toBeNull();
        // A duration within 2s of a capped bucket folds into the nearest.
        const folded = obs.applyObservation(buckets, 1001.5, 'kodi', NOW);
        expect(folded).toHaveLength(24);
        expect(folded[0].count).toBe(2);
        expect(folded[0].sources).toEqual(['mpv', 'kodi']);
    });
});

describe('duration-observations: recordObservation gating', () => {
    let obs;
    let mongo;
    let col;
    beforeEach(() => {
        jest.resetModules();
        mongo = require('../../src/services/mongodb');
        col = {
            updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }),
            findOne: jest.fn().mockResolvedValue(null),
            createIndex: jest.fn().mockResolvedValue()
        };
        mongo.getCollection.mockResolvedValue(col);
        obs = require('../../src/services/duration-observations');
        delete process.env.DURATION_CAPTURE_V1;
    });
    afterEach(() => { delete process.env.DURATION_CAPTURE_V1; });

    test('flag off: nothing is recorded', async () => {
        await obs.recordObservation('tt0903747:1:1', 1800, 'emby');
        expect(mongo.getCollection).not.toHaveBeenCalled();
    });

    test('flag on, invalid duration: nothing is recorded', async () => {
        process.env.DURATION_CAPTURE_V1 = 'true';
        await obs.recordObservation('tt0903747:1:1', 30, 'emby');
        await obs.recordObservation('tt0903747:1:1', 'abc', 'emby');
        expect(mongo.getCollection).not.toHaveBeenCalled();
    });

    test('flag on, unknown source label: nothing is recorded', async () => {
        process.env.DURATION_CAPTURE_V1 = 'true';
        await obs.recordObservation('tt0903747:1:1', 1800, 'carrier-pigeon');
        expect(mongo.getCollection).not.toHaveBeenCalled();
    });

    test('flag on, valid: increments the matching bucket atomically', async () => {
        process.env.DURATION_CAPTURE_V1 = 'true';
        await obs.recordObservation('tt0903747:1:1', 1800.2, 'emby');
        expect(mongo.getCollection).toHaveBeenCalledWith('durationObservations');
        expect(col.updateOne).toHaveBeenCalledWith(
            { fullId: 'tt0903747:1:1', 'buckets.duration': 1800 },
            expect.objectContaining({ $inc: { 'buckets.$.count': 1 } })
        );
    });

    test('flag on, first observation for an episode upserts a new doc', async () => {
        process.env.DURATION_CAPTURE_V1 = 'true';
        col.updateOne
            .mockResolvedValueOnce({ matchedCount: 0 })
            .mockResolvedValueOnce({ matchedCount: 0, upsertedCount: 1 });
        await obs.recordObservation('tt0903747:1:1', 1800, 'stremio-probe');
        const upsert = col.updateOne.mock.calls[1];
        expect(upsert[1].$setOnInsert.buckets[0]).toMatchObject({ duration: 1800, count: 1, sources: ['stremio-probe'] });
        expect(upsert[2]).toEqual({ upsert: true });
    });

    test('a storage failure is swallowed, never thrown', async () => {
        process.env.DURATION_CAPTURE_V1 = 'true';
        mongo.getCollection.mockRejectedValue(new Error('mongo down'));
        await expect(obs.recordObservation('tt0903747:1:1', 1800, 'emby')).resolves.toBeUndefined();
    });
});

describe('skip-service: sourceDuration intake (Phase 0)', () => {
    let skipService;
    let skipRepository;
    beforeEach(() => {
        jest.resetModules();
        jest.clearAllMocks();
        process.env.SOFT_DELETE_V2 = 'true';
        process.env.VALIDATION_V2 = 'true';
        delete process.env.MODERATION_V2;
        skipRepository = require('../../src/repositories/skip.repository');
        skipRepository.findOne.mockResolvedValue(null);
        skipRepository.findByFullId.mockResolvedValue(null);
        skipService = require('../../src/services/skip-service');
    });
    afterEach(() => { delete process.env.DURATION_CAPTURE_V1; });

    test('valid sourceDuration is stored on the segment when capture is on', async () => {
        process.env.DURATION_CAPTURE_V1 = 'true';
        const seg = await skipService.addSkipSegment('tt0903747:1:1', 228, 246, 'Intro', 'tester', false, { sourceDuration: 2543.5 });
        expect(seg).toBeTruthy();
        expect(seg.sourceDuration).toBe(2543.5);
        const stored = skipRepository.addSegment.mock.calls[0][1];
        expect(stored.sourceDuration).toBe(2543.5);
    });

    test('invalid sourceDuration is dropped and the submission still succeeds', async () => {
        process.env.DURATION_CAPTURE_V1 = 'true';
        const seg = await skipService.addSkipSegment('tt0903747:1:1', 228, 246, 'Intro', 'tester', false, { sourceDuration: 30 });
        expect(seg).toBeTruthy();
        expect(seg.sourceDuration).toBeUndefined();
        const seg2 = await skipService.addSkipSegment('tt0903747:1:2', 10, 30, 'Intro', 'tester', false, { sourceDuration: 'abc' });
        expect(seg2).toBeTruthy();
        expect(seg2.sourceDuration).toBeUndefined();
    });

    test('capture off: sourceDuration is ignored entirely', async () => {
        delete process.env.DURATION_CAPTURE_V1;
        const seg = await skipService.addSkipSegment('tt0903747:1:1', 228, 246, 'Intro', 'tester', false, { sourceDuration: 2543.5 });
        expect(seg).toBeTruthy();
        expect(seg.sourceDuration).toBeUndefined();
    });

    test('no sourceDuration passed: segment shape is unchanged', async () => {
        process.env.DURATION_CAPTURE_V1 = 'true';
        const seg = await skipService.addSkipSegment('tt0903747:1:1', 228, 246, 'Intro', 'tester');
        expect(seg).toBeTruthy();
        expect(seg.sourceDuration).toBeUndefined();
    });
});
