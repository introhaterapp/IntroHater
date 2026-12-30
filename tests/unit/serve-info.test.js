// Serve info (arm107) — skip-service grouping and the read routes.
//
// Three layers:
//  1. attachServeInfo clusters within one document and label over
//     the non-soft-deleted segments (the triage precedent): deleted
//     peers never count, other labels never join, and every segment
//     ends up carrying both fields.
//  2. getSegments with { withInfo: true } serves the fields through
//     merging; a plain getSegments never sees them, and the two
//     shapes live in separate read-cache entries.
//  3. The three public read routes (v1 native, v1 SponsorBlock,
//     legacy /api) ask for the info variant, and the fields reach
//     the wire on all of them.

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

const skipService = require('../../src/services/skip-service');
const skipRepository = require('../../src/repositories/skip.repository');

const seg = (overrides = {}) => ({
    start: 10, end: 40, label: 'Intro', votes: 1, verified: false,
    source: 'community', reportCount: 0, ...overrides
});

describe('attachServeInfo — grouping rules', () => {
    it('counts agreeing peers in the same label cluster', () => {
        const a = seg({ start: 0, end: 90 });
        const b = seg({ start: 3, end: 93, source: 'other' });
        skipService.attachServeInfo([[a, b]]);
        expect(a.submissionCount).toBe(2);
        expect(b.submissionCount).toBe(2);
        expect(a.confidence).toBe(0.55);
    });

    it('never counts a soft-deleted peer, and the deleted segment itself gets singleton info', () => {
        const a = seg({ start: 0, end: 90 });
        const deleted = seg({ start: 1, end: 91, deletedAt: '2026-12-29T00:00:00.000Z' });
        skipService.attachServeInfo([[a, deleted]]);
        expect(a.submissionCount).toBe(1);
        expect(deleted.submissionCount).toBe(1);
        expect(typeof deleted.confidence).toBe('number');
    });

    it('keeps labels separate even at identical times', () => {
        const intro = seg({ label: 'Intro' });
        const outro = seg({ label: 'Outro' });
        skipService.attachServeInfo([[intro, outro]]);
        expect(intro.submissionCount).toBe(1);
        expect(outro.submissionCount).toBe(1);
    });

    it('keeps documents separate: identical segments in different docs do not cluster', () => {
        const a = seg();
        const b = seg({ source: 'other' });
        skipService.attachServeInfo([[a], [b]]);
        expect(a.submissionCount).toBe(1);
        expect(b.submissionCount).toBe(1);
    });

    it('does not count a peer outside the cluster tolerance', () => {
        const a = seg({ start: 0, end: 90 });
        const far = seg({ start: 200, end: 290 });
        skipService.attachServeInfo([[a, far]]);
        expect(a.submissionCount).toBe(1);
        expect(far.submissionCount).toBe(1);
    });
});

describe('getSegments — the withInfo read path', () => {
    const EP = 'tt0000007:1:1';
    const DOC = {
        fullId: EP,
        segments: [
            { start: 0, end: 90.04, label: 'Intro', votes: 1, verified: true, source: 'a', reportCount: 0 },
            { start: 3.22, end: 93.22, label: 'Intro', votes: 1, verified: true, source: 'b', reportCount: 0 },
            { start: 1460, end: 1550, label: 'Credits', votes: 1, verified: true, source: 'a', reportCount: 0 }
        ]
    };

    beforeEach(() => {
        skipRepository.findByFullId.mockImplementation(async (id) =>
            id === EP ? JSON.parse(JSON.stringify(DOC)) : null);
    });

    it('serves confidence and submissionCount, computed from the document cluster', async () => {
        const out = await skipService.getSegments(EP, { withInfo: true });
        const intro = out.find(s => s.label === 'Intro');
        expect(intro.submissionCount).toBe(2);
        // verified pair: 0.5 + 0.2 + 0.05 cluster = 0.75
        expect(intro.confidence).toBe(0.75);
        const credits = out.find(s => s.label === 'Credits');
        expect(credits.submissionCount).toBe(1);
        expect(credits.confidence).toBe(0.7);
    });

    it('a plain read of another episode carries neither field', async () => {
        const EP2 = 'tt0000008:1:1';
        skipRepository.findByFullId.mockImplementation(async (id) =>
            id === EP2 ? JSON.parse(JSON.stringify({ ...DOC, fullId: EP2 })) : null);
        const out = await skipService.getSegments(EP2);
        expect(out.length).toBeGreaterThan(0);
        for (const s of out) {
            expect(s).not.toHaveProperty('confidence');
            expect(s).not.toHaveProperty('submissionCount');
        }
    });

    it('the two shapes are cached separately for the same episode', async () => {
        const EP3 = 'tt0000009:1:1';
        skipRepository.findByFullId.mockImplementation(async (id) =>
            id === EP3 ? JSON.parse(JSON.stringify({ ...DOC, fullId: EP3 })) : null);
        const plainFirst = await skipService.getSegments(EP3);
        const infoSecond = await skipService.getSegments(EP3, { withInfo: true });
        expect(plainFirst[0]).not.toHaveProperty('confidence');
        expect(infoSecond.find(s => s.label === 'Intro').submissionCount).toBe(2);
        const plainAgain = await skipService.getSegments(EP3);
        expect(plainAgain[0]).not.toHaveProperty('confidence');
    });
});
