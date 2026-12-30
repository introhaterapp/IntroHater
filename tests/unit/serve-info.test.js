// Serve info (arm107) — skip-service matching and the read path.
//
// Three layers:
//  1. attachServeInfoFromDocs matches each served segment against
//     the clusters of stored segments in its own document (episode
//     doc, or the series doc for seriesSkip segments): soft-deleted
//     stored segments never count, other labels never join, and a
//     served segment with no stored counterpart gets singleton
//     info. The served array itself is never reclustered.
//  2. getSegments with { withInfo: true } serves the fields through
//     the unchanged base path plus the attach; a plain getSegments
//     never sees them, and the two shapes live in separate
//     read-cache entries.
//  3. The three public read routes (v1 native, v1 SponsorBlock,
//     legacy /api) ask for the info variant, and the fields reach
//     the wire on all of them (serve-info-routes.test.js).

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

describe('attachServeInfoFromDocs — matching rules', () => {
    const EP = 'tt0000007:1:1';
    const SERIES = 'tt0000007';
    const stored = (overrides = {}) => ({
        start: 0, end: 90, label: 'Intro', votes: 1, verified: true, reportCount: 0, ...overrides
    });
    const servedSeg = (overrides = {}) => ({
        videoId: EP, start: 0, end: 93, label: 'Intro', votes: 1, verified: true,
        reportCount: 0, seriesSkip: false, ...overrides
    });

    function mockDocs({ episode = null, series = null } = {}) {
        skipRepository.findByFullId.mockImplementation(async (id) => {
            if (id === EP && episode) return JSON.parse(JSON.stringify({ fullId: EP, segments: episode }));
            if (id === SERIES && series) return JSON.parse(JSON.stringify({ fullId: SERIES, segments: series }));
            return null;
        });
    }

    beforeEach(() => {
        skipRepository.findBySeriesId.mockReset().mockResolvedValue([]);
        skipRepository.findByFullId.mockReset().mockResolvedValue(null);
    });

    it('counts the stored cluster behind a served (merged) segment', async () => {
        mockDocs({ episode: [stored({ end: 90.04 }), stored({ start: 3.22, end: 93.22 })] });
        const s = servedSeg();
        await skipService.attachServeInfoFromDocs(EP, [s]);
        expect(s.submissionCount).toBe(2);
        // verified, ballotNet 0, cluster of 2: 0.5 + 0.2 + 0.05
        expect(s.confidence).toBe(0.75);
    });

    it('gives singleton info to a served segment with no stored counterpart', async () => {
        mockDocs({ episode: [stored({ start: 500, end: 590 })] });
        const s = servedSeg();
        await skipService.attachServeInfoFromDocs(EP, [s]);
        expect(s.submissionCount).toBe(1);
        expect(s.confidence).toBe(0.7);
    });

    it('never counts a soft-deleted stored peer', async () => {
        mockDocs({
            episode: [stored({ end: 90.04 }),
            stored({ start: 3.22, end: 93.22, deletedAt: '2026-12-29T00:00:00.000Z' })]
        });
        const s = servedSeg();
        await skipService.attachServeInfoFromDocs(EP, [s]);
        expect(s.submissionCount).toBe(1);
    });

    it('keeps labels separate even at identical times', async () => {
        mockDocs({ episode: [stored({ label: 'Credits' }), stored({ label: 'Credits', start: 2, end: 92 })] });
        const s = servedSeg();
        await skipService.attachServeInfoFromDocs(EP, [s]);
        expect(s.submissionCount).toBe(1);
    });

    it('matches a seriesSkip against the series doc, not the episode doc', async () => {
        mockDocs({
            episode: [stored({}), stored({ start: 2, end: 92 }), stored({ start: 4, end: 94 })],
            series: [stored({ seriesSkip: true }), stored({ seriesSkip: true, start: 2, end: 92 })]
        });
        const s = servedSeg({ seriesSkip: true });
        await skipService.attachServeInfoFromDocs(EP, [s]);
        expect(s.submissionCount).toBe(2);
    });

    it('attaches singleton info when the document lookup fails', async () => {
        skipRepository.findBySeriesId.mockRejectedValue(new Error('db down'));
        const s = servedSeg({ videoId: SERIES });
        await skipService.attachServeInfoFromDocs(SERIES, [s]);
        expect(s.submissionCount).toBe(1);
        expect(s.confidence).toBe(0.7);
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
