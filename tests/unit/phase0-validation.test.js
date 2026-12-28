// Phase 0 WS3 — one validation service, origin-based trust, series
// hold (SPEC-PHASE0.md). Covers: the rule matrix at the validator, the
// same rules enforced inside addSkipSegment for every origin, trust
// derived from origin (never from a client-controlled name), alias
// normalization, and the heldSeries lifecycle.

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
jest.mock('../../src/config/upstream', () => {
    const actual = jest.requireActual('../../src/config/upstream');
    return {
        ...actual,
        // The flag-off legacy path trusts segments by source name; the
        // suite's fixture source must be in the trusted list for that
        // path to be exercised. (The flag-on path ignores names and
        // trusts origins only, as the neighboring test asserts.)
        TRUSTED_SOURCES: ['external-source-c']
    };
});

describe('Phase 0 WS3 — validation service, origin trust, series hold', () => {
    let skipService;
    let skipRepository;

    const loadService = () => {
        jest.resetModules();
        skipRepository = require('../../src/repositories/skip.repository');
        return require('../../src/services/skip-service');
    };

    beforeEach(() => {
        jest.clearAllMocks();
        process.env.VALIDATION_V2 = 'true';
        skipService = loadService();
    });

    afterEach(() => {
        delete process.env.VALIDATION_V2;
    });

    describe('validateSegmentSubmission rule matrix', () => {
        const v = (input) => skipService.validateSegmentSubmission(input);
        const base = { fullId: 'tt0000001:1:1', start: 10, end: 100, label: 'Intro' };

        it('accepts a canonical submission unchanged', () => {
            expect(v(base)).toEqual(base);
        });

        it('normalizes aliases OP/Opening → Intro and ED → Outro', () => {
            expect(v({ ...base, label: 'OP' }).label).toBe('Intro');
            expect(v({ ...base, label: 'Opening' }).label).toBe('Intro');
            expect(v({ ...base, label: 'ED' }).label).toBe('Outro');
        });

        it('defaults a missing label to Intro', () => {
            expect(v({ fullId: base.fullId, start: 10, end: 100 }).label).toBe('Intro');
        });

        it('rejects unknown labels instead of rewriting them', () => {
            expect(() => v({ ...base, label: 'Banana' })).toThrow(skipService.SegmentValidationError);
            expect(() => v({ ...base, label: 'Sponsor' })).toThrow(/Unknown segment label/);
        });

        it('rejects malformed IDs', () => {
            for (const fullId of ['movie123', 'tt123:1:1', 'tt0000001:1', '', 'tt0000001:1:1:extra', 42, null]) {
                expect(() => v({ ...base, fullId })).toThrow(skipService.SegmentValidationError);
            }
        });

        it('accepts bare and episode tt IDs and legacy kitsu IDs', () => {
            expect(v({ ...base, fullId: 'tt0000001' }).fullId).toBe('tt0000001');
            expect(v({ ...base, fullId: 'tt12345678:12:345' }).fullId).toBe('tt12345678:12:345');
            expect(v({ ...base, fullId: 'kitsu:12345:2' }).fullId).toBe('kitsu:12345:2');
        });

        it('rejects bad times: negative, reversed, NaN, beyond the 6h ceiling', () => {
            expect(() => v({ ...base, start: -1 })).toThrow(/Invalid segment times/);
            expect(() => v({ ...base, start: 100, end: 100 })).toThrow(/Invalid segment times/);
            expect(() => v({ ...base, start: NaN })).toThrow(/must be numbers/);
            expect(() => v({ ...base, start: 0, end: 86400 })).toThrow(/Invalid segment times/);
            expect(() => v({ ...base, start: 0, end: 21601 })).toThrow(/Invalid segment times/);
            expect(v({ fullId: base.fullId, start: 20700, end: 21600, label: 'Credits' })).toBeTruthy();
        });

        it('enforces per-label duration caps: 5–300 general, 5–900 Credits', () => {
            expect(() => v({ ...base, start: 0, end: 4 })).toThrow(/duration/);
            expect(v({ ...base, start: 0, end: 300 })).toBeTruthy();
            expect(() => v({ ...base, start: 0, end: 301 })).toThrow(/duration/);
            expect(v({ ...base, label: 'Credits', start: 0, end: 900 })).toBeTruthy();
            expect(() => v({ ...base, label: 'Credits', start: 0, end: 901 })).toThrow(/duration/);
            expect(() => v({ ...base, label: 'Recap', start: 0, end: 400 })).toThrow(/duration/);
        });
    });

    describe('addSkipSegment enforcement and origin trust', () => {
        it("an API key named 'external-source-c' lands UNVERIFIED (name is not trust)", async () => {
            const seg = await skipService.addSkipSegment('tt0000001:1:1', 10, 100, 'Intro', 'external-source-c');
            expect(seg).not.toBeNull();
            expect(seg.verified).toBe(false);
            expect(skipRepository.addSegment).toHaveBeenCalledTimes(1);
        });

        it('importer origin is verified regardless of the name it carries', async () => {
            const seg = await skipService.addSkipSegment('tt0000001:1:1', 10, 100, 'Intro', 'some-random-name', false, { origin: 'importer' });
            expect(seg.verified).toBe(true);
        });

        it('fallback origin is verified', async () => {
            const seg = await skipService.addSkipSegment('tt0000001:1:1', 10, 100, 'Intro', 'whatever', false, { origin: 'fallback' });
            expect(seg.verified).toBe(true);
        });

        it('chapter backfill is never auto-verified', async () => {
            const seg = await skipService.addSkipSegment('tt0000001:1:1', 10, 100, 'Intro', 'chapter-bot', false, { origin: 'chapter' });
            expect(seg.verified).toBe(false);
        });

        it('a 0–86400 human submission throws a validation error and stores nothing', async () => {
            await expect(skipService.addSkipSegment('tt0000001:1:1', 0, 86400, 'Intro', 'some-user'))
                .rejects.toThrow(skipService.SegmentValidationError);
            expect(skipRepository.addSegment).not.toHaveBeenCalled();
        });

        it('a 0–86400 importer submission is skipped (null), not thrown', async () => {
            const seg = await skipService.addSkipSegment('tt0000001:1:1', 0, 86400, 'Intro', 'external-source-c', false, { origin: 'importer' });
            expect(seg).toBeNull();
            expect(skipRepository.addSegment).not.toHaveBeenCalled();
        });

        it('an unknown label from a human throws; from an importer it is skipped', async () => {
            await expect(skipService.addSkipSegment('tt0000001:1:1', 10, 100, 'Banana', 'some-user'))
                .rejects.toThrow(/Unknown segment label/);
            const seg = await skipService.addSkipSegment('tt0000001:1:1', 10, 100, 'Banana', 'external-source-c', false, { origin: 'importer' });
            expect(seg).toBeNull();
        });

        it('stores the normalized alias label', async () => {
            const seg = await skipService.addSkipSegment('tt0000001:1:1', 10, 100, 'OP', 'some-user');
            expect(seg.label).toBe('Intro');
            expect(skipRepository.addSegment.mock.calls[0][1].label).toBe('Intro');
        });

        it('flag off: legacy name trust and legacy acceptance are unchanged', async () => {
            delete process.env.VALIDATION_V2;
            const seg = await skipService.addSkipSegment('tt0000001:1:1', 0, 86400, 'Intro', 'external-source-c');
            expect(seg).not.toBeNull();
            expect(seg.verified).toBe(true);
        });
    });

    describe('series hold', () => {
        it('a series-wide submission is stored held and is not served', async () => {
            const seg = await skipService.addSkipSegment('tt0000001:1:1', 10, 100, 'Intro', 'some-user', true);
            expect(seg.heldSeries).toBe(true);
            expect(seg.seriesSkip).toBe(true);

            const stored = skipRepository.addSegment.mock.calls[0][1];
            const seriesDoc = { fullId: 'tt0000001', segments: [stored] };
            const epDoc = { fullId: 'tt0000001:1:1', segments: [] };
            skipRepository.findByFullId.mockImplementation(async (id) =>
                id === 'tt0000001' ? seriesDoc : (id === 'tt0000001:1:1' ? epDoc : null));

            const served = await skipService.getSegments('tt0000001:1:1');
            expect(served).toHaveLength(0);
        });

        it('admin approve clears heldSeries (and verifies)', async () => {
            const doc = {
                fullId: 'tt0000001',
                segments: [{ start: 10, end: 100, label: 'Intro', verified: false, seriesSkip: true, heldSeries: true, reportCount: 2 }]
            };
            skipRepository.findByFullId.mockResolvedValue(doc);

            const ok = await skipService.resolveModeration('tt0000001', 0, 'approve');
            expect(ok).toBe(true);
            const saved = skipRepository.updateSegments.mock.calls[0][1];
            expect(saved[0].verified).toBe(true);
            expect(saved[0].reportCount).toBe(0);
            expect(saved[0].heldSeries).toBeUndefined();
        });

        it('an episode-level submission is not held', async () => {
            const seg = await skipService.addSkipSegment('tt0000001:1:1', 10, 100, 'Intro', 'some-user', false);
            expect(seg.heldSeries).toBeUndefined();
        });
    });
});
