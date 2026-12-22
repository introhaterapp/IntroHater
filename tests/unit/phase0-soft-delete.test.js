
// Phase 0 WS2 — soft deletes & tombstones (SPEC-PHASE0.md).
// Covers: moderation delete marks instead of splicing (flag on) and
// still splices (flag off); read paths hide soft-deleted segments;
// the moderation queue excludes them; automated writers are blocked
// by tombstones within ±2s but not beyond; human re-submissions of a
// deleted timing are stored.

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

describe('Phase 0 WS2 — soft deletes & tombstones', () => {
    let skipService;
    let skipRepository;
    let catalogService;

    const loadService = () => {
        jest.resetModules();
        skipRepository = require('../../src/repositories/skip.repository');
        catalogService = require('../../src/services/catalog');
        return require('../../src/services/skip-service');
    };

    beforeEach(() => {
        jest.clearAllMocks();
        process.env.SOFT_DELETE_V2 = 'true';
    });

    afterEach(() => {
        delete process.env.SOFT_DELETE_V2;
    });

    describe('moderation delete', () => {
        it('marks deletedAt/deletedBy instead of splicing when the flag is on', async () => {
            skipService = loadService();
            const doc = {
                fullId: 'tt0000001:1:1',
                segments: [
                    { start: 10, end: 20, label: 'Intro', verified: true },
                    { start: 30, end: 40, label: 'Outro', verified: false }
                ]
            };
            skipRepository.findByFullId.mockResolvedValue(doc);

            const ok = await skipService.resolveModeration('tt0000001:1:1', 0, 'delete');
            expect(ok).toBe(true);

            expect(skipRepository.updateSegments).toHaveBeenCalledTimes(1);
            const saved = skipRepository.updateSegments.mock.calls[0][1];
            expect(saved).toHaveLength(2);
            expect(saved[0].deletedAt).toBeTruthy();
            expect(saved[0].deletedBy).toBe('admin');
            expect(saved[1].deletedAt).toBeUndefined();
            // The episode's catalog entry is re-baked without the segment.
            expect(catalogService.registerShow).toHaveBeenCalled();
            const baked = catalogService.registerShow.mock.calls[0][2];
            expect(baked.map(s => s.label)).toEqual(['Outro']);
        });

        it('still splices when the flag is off (legacy)', async () => {
            delete process.env.SOFT_DELETE_V2;
            skipService = loadService();
            const doc = {
                fullId: 'tt0000001:1:1',
                segments: [
                    { start: 10, end: 20, label: 'Intro', verified: true },
                    { start: 30, end: 40, label: 'Outro', verified: false }
                ]
            };
            skipRepository.findByFullId.mockResolvedValue(doc);

            const ok = await skipService.resolveModeration('tt0000001:1:1', 0, 'delete');
            expect(ok).toBe(true);
            const saved = skipRepository.updateSegments.mock.calls[0][1];
            expect(saved).toHaveLength(1);
            expect(saved[0].label).toBe('Outro');
        });
    });

    describe('read paths', () => {
        const epDoc = () => ({
            fullId: 'tt0000001:1:1',
            segments: [
                { start: 10, end: 20, label: 'Intro', verified: true },
                { start: 30, end: 40, label: 'Intro', verified: true, deletedAt: '2026-12-20T00:00:00.000Z', deletedBy: 'admin' }
            ]
        });

        it('getSegments hides soft-deleted segments when the flag is on', async () => {
            skipService = loadService();
            skipRepository.findByFullId.mockImplementation(async (id) =>
                id === 'tt0000001:1:1' ? epDoc() : null);

            const result = await skipService.getSegments('tt0000001:1:1');
            expect(result).toHaveLength(1);
            expect(result[0].start).toBe(10);
            expect(result[0].end).toBe(20);
        });

        it('getSegments serves deletedAt-bearing segments when the flag is off (fields are inert)', async () => {
            delete process.env.SOFT_DELETE_V2;
            skipService = loadService();
            skipRepository.findByFullId.mockImplementation(async (id) =>
                id === 'tt0000001:1:1' ? epDoc() : null);

            const result = await skipService.getSegments('tt0000001:1:1');
            expect(result).toHaveLength(2);
        });

        it('getPendingModeration excludes soft-deleted segments from both lists', async () => {
            skipService = loadService();
            skipRepository.getPendingModeration.mockResolvedValue([{
                fullId: 'tt0000001:1:1',
                segments: [
                    { start: 10, end: 20, label: 'Intro', verified: false },
                    { start: 30, end: 40, label: 'Intro', verified: false, deletedAt: '2026-12-20T00:00:00.000Z' },
                    { start: 50, end: 60, label: 'Intro', verified: true, reportCount: 3, deletedAt: '2026-12-20T00:00:00.000Z' }
                ]
            }]);

            const { pending, reported } = await skipService.getPendingModeration();
            expect(pending).toHaveLength(1);
            expect(pending[0].start).toBe(10);
            expect(reported).toHaveLength(0);
        });
    });

    describe('tombstones', () => {
        const docWithTombstone = () => ({
            fullId: 'tt0000001:1:1',
            segments: [
                { start: 100, end: 190, label: 'Intro', verified: true, source: 'external-source', deletedAt: '2026-12-20T00:00:00.000Z', deletedBy: 'admin' }
            ]
        });

        it('blocks an importer re-storing a deleted segment within ±2s', async () => {
            skipService = loadService();
            skipRepository.findOne.mockResolvedValue(docWithTombstone());

            const result = await skipService.addSkipSegment(
                'tt0000001:1:1', 102, 188, 'Intro', 'external-source', false, { origin: 'importer' });
            expect(result).toBeNull();
            expect(skipRepository.addSegment).not.toHaveBeenCalled();
        });

        it('blocks a fallback lookup re-storing a deleted segment', async () => {
            skipService = loadService();
            skipRepository.findOne.mockResolvedValue(docWithTombstone());

            const result = await skipService.addSkipSegment(
                'tt0000001:1:1', 100, 190, 'Intro', 'external-source-b', false, { origin: 'fallback' });
            expect(result).toBeNull();
            expect(skipRepository.addSegment).not.toHaveBeenCalled();
        });

        it('allows an importer segment that does not overlap the tombstone', async () => {
            skipService = loadService();
            skipRepository.findOne.mockResolvedValue(docWithTombstone());

            // Loop 1 (F4): the tombstone match is overlap-based now —
            // [103, 187] sits inside the deleted [100, 190] (IoU 0.93)
            // and IS blocked; a segment with no overlap is not.
            const result = await skipService.addSkipSegment(
                'tt0000001:1:1', 300, 380, 'Intro', 'external-source', false, { origin: 'importer' });
            expect(result).not.toBeNull();
            expect(skipRepository.addSegment).toHaveBeenCalledTimes(1);
        });

        it('does not tombstone-block a different label', async () => {
            skipService = loadService();
            skipRepository.findOne.mockResolvedValue(docWithTombstone());

            const result = await skipService.addSkipSegment(
                'tt0000001:1:1', 100, 190, 'Recap', 'external-source', false, { origin: 'importer' });
            expect(result).not.toBeNull();
            expect(skipRepository.addSegment).toHaveBeenCalledTimes(1);
        });

        it('stores a human re-submission of a deleted timing, unverified, not duplicate-blocked', async () => {
            skipService = loadService();
            skipRepository.findOne.mockResolvedValue(docWithTombstone());

            const result = await skipService.addSkipSegment(
                'tt0000001:1:1', 100, 190, 'Intro', 'some-user');
            expect(result).not.toBeNull();
            expect(result.verified).toBe(false);
            expect(skipRepository.addSegment).toHaveBeenCalledTimes(1);
        });

        it('does not block automated writers when the flag is off (legacy resurrection path unchanged)', async () => {
            delete process.env.SOFT_DELETE_V2;
            skipService = loadService();
            // Use timings with no overlap against the deleted segment
            // so only the (disabled) tombstone could block the write —
            // the IoU duplicate rule (Loop 1, F4) is not flag-gated and
            // would catch an overlapping copy in both modes.
            skipRepository.findOne.mockResolvedValue(docWithTombstone());

            const result = await skipService.addSkipSegment(
                'tt0000001:1:1', 300, 380, 'Intro', 'external-source', false, { origin: 'importer' });
            expect(result).not.toBeNull();
            expect(skipRepository.addSegment).toHaveBeenCalledTimes(1);
        });
    });
});
