// Community-signal triage (arm106) — getPendingModeration.
//
// Pins that the pending queue comes back ordered by the
// server-computed triage score (desc), newest first within a tie,
// with a fully deterministic final tiebreak, and that the reported
// list keeps its storage order while also carrying the triage
// breakdown. Repository and reputation reads are mocked; the
// scoring itself is the real consensus.triageForSegment.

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
jest.mock('../../src/services/moderation-v2', () => ({
    moderationV2: jest.fn(() => false),
    getSourceReputation: jest.fn().mockResolvedValue(null),
    getExceptions: jest.fn().mockResolvedValue({ held: [], conflicts: [] }),
    getHeldSegments: jest.fn().mockResolvedValue([]),
    getOpenConflicts: jest.fn().mockResolvedValue([]),
    recordConflict: jest.fn(),
    resolveConflict: jest.fn(),
    runNightly: jest.fn(),
    loadNightlyConfig: jest.fn(),
    _resetReputationMemo: jest.fn()
}));

describe('getPendingModeration — community-signal triage order', () => {
    let skipService;
    let skipRepository;
    let moderationV2;

    const loadService = () => {
        jest.resetModules();
        skipRepository = require('../../src/repositories/skip.repository');
        moderationV2 = require('../../src/services/moderation-v2');
        return require('../../src/services/skip-service');
    };

    beforeEach(() => {
        jest.clearAllMocks();
        moderationV2 = require('../../src/services/moderation-v2');
        moderationV2.getSourceReputation.mockResolvedValue(null);
    });

    const docs = () => ([
        {
            fullId: 'tt0000001:1:1',
            segments: [
                { start: 10, end: 40, label: 'Intro', votes: 1, verified: false, source: 'community', reportCount: 0, createdAt: '2026-12-01T00:00:00.000Z' },
                { start: 12, end: 42, label: 'Intro', votes: 1, verified: false, source: 'aniskip', reportCount: 0, createdAt: '2026-12-02T00:00:00.000Z' }
            ]
        },
        {
            fullId: 'tt0000002:1:1',
            segments: [
                { start: 5, end: 30, label: 'Intro', votes: 1, verified: false, source: 'trusted-source', reportCount: 0, createdAt: '2026-12-03T00:00:00.000Z' },
                { start: 0, end: 90, label: 'Intro', votes: 4, verified: true, source: 'community', reportCount: 2, createdAt: '2026-11-01T00:00:00.000Z' }
            ]
        },
        {
            fullId: 'tt0000003:1:1',
            segments: [
                {
                    start: 20, end: 50, label: 'Intro', votes: 3, votesBase: 1, verified: false, source: 'community', reportCount: 0,
                    createdAt: '2026-12-01T12:00:00.000Z',
                    voters: [{ by: 'a', value: 1 }, { by: 'b', value: 1 }]
                }
            ]
        }
    ]);

    it('orders by score desc, then newest first, with triage attached', async () => {
        skipService = loadService();
        moderationV2.getSourceReputation.mockImplementation(async (source) =>
            source === 'trusted-source' ? { source, total: 40, agreed: 40, agreement: 1 } : null);
        skipRepository.getPendingModeration.mockResolvedValue(docs());

        const { pending, reported } = await skipService.getPendingModeration();

        // Scores: tt0000002 seg (reputation +2) = 2, tt0000003 seg
        // (ballotNet +2) = 2, the tt0000001 pair agree with each
        // other = 1 each. The 2-tie breaks newest first
        // (Dec 3 before Dec 1 noon); the 1-tie likewise
        // (Dec 2 before Dec 1).
        expect(pending.map(p => `${p.fullId}#${p.index}`)).toEqual([
            'tt0000002:1:1#0',
            'tt0000003:1:1#0',
            'tt0000001:1:1#1',
            'tt0000001:1:1#0'
        ]);
        expect(pending[0].triage).toMatchObject({ score: 2, reputation: 2, ballotNet: 0 });
        expect(pending[1].triage).toMatchObject({ score: 2, ballotNet: 2, ballots: 2, votes: 3 });
        expect(pending[2].triage).toMatchObject({ score: 1, agreeing: 1, verifiedAgreeing: 0 });
        expect(pending[3].triage).toMatchObject({ score: 1, agreeing: 1, verifiedAgreeing: 0 });

        // The verified-but-reported segment is not pending; it is
        // in the reported list, in storage order, with its triage.
        expect(pending.some(p => p.verified)).toBe(false);
        expect(reported).toHaveLength(1);
        expect(reported[0]).toMatchObject({ fullId: 'tt0000002:1:1', index: 1 });
        expect(reported[0].triage).toMatchObject({ reports: 2, score: -4 });
    });

    it('a reputation read failure leaves the queue working, scored without it', async () => {
        skipService = loadService();
        moderationV2.getSourceReputation.mockRejectedValue(new Error('db down'));
        skipRepository.getPendingModeration.mockResolvedValue(docs());

        const { pending } = await skipService.getPendingModeration();
        expect(pending).toHaveLength(4);
        // No reputation anywhere: the ballot-backed item leads.
        expect(pending[0]).toMatchObject({ fullId: 'tt0000003:1:1' });
        expect(pending[0].triage).toMatchObject({ score: 2, reputation: 0 });
        expect(pending.every(p => p.triage && typeof p.triage.score === 'number')).toBe(true);
    });

    it('an empty repository result stays an empty queue', async () => {
        skipService = loadService();
        skipRepository.getPendingModeration.mockResolvedValue([]);
        await expect(skipService.getPendingModeration()).resolves.toEqual({ pending: [], reported: [], absences: [] });
    });
});
