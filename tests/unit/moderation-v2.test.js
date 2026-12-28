// Moderation V2 — consensus clustering, verified rules, serving
// selection (including the Stranger Things S4E1 regression shape),
// intake sanity holds, source reputation tally, and the nightly
// behavior rule. The pure rules are tested directly; the read/write
// integration goes through skip-service with mocked repositories,
// following the existing skip-service test pattern.
jest.mock('../../src/repositories/skip.repository', () => ({
    ensureInit: jest.fn().mockResolvedValue(),
    findByFullId: jest.fn().mockResolvedValue(null),
    findBySeriesId: jest.fn().mockResolvedValue([]),
    getRecentSegments: jest.fn().mockResolvedValue([]),
    getContributorBreakdown: jest.fn().mockResolvedValue([]),
    getGlobalStats: jest.fn().mockResolvedValue([{ total: 0 }]),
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
jest.mock('../../src/repositories/user.repository', () => ({
    findByUserId: jest.fn().mockResolvedValue(null)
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
const mockExceptionsCol = { updateMany: jest.fn().mockResolvedValue({}), find: jest.fn() };
jest.mock('../../src/services/mongodb', () => ({
    getCollection: jest.fn(async () => mockExceptionsCol),
    connect: jest.fn(async () => ({}))
}));

const consensus = require('../../src/services/consensus');

const seg = (start, end, extra = {}) => ({ start, end, label: 'Intro', votes: 1, ...extra });

describe('consensus clustering', () => {
    test('segments within 10s on both boundaries cluster together', () => {
        const clusters = consensus.clusterSegments([
            seg(530, 580), seg(531, 580), seg(530, 590), seg(75, 165)
        ]);
        expect(clusters).toHaveLength(2);
        expect(clusters.map(c => c.length).sort()).toEqual([1, 3]);
    });

    test('a segment 11s off on one boundary starts a new cluster', () => {
        const clusters = consensus.clusterSegments([seg(100, 200), seg(100, 211)]);
        expect(clusters).toHaveLength(2);
    });

    test('cluster is verified by two distinct sources', () => {
        const c = consensus.summarizeCluster([
            seg(530, 580, { source: 'external-source' }),
            seg(531, 580, { source: 'external-source-c' })
        ]);
        expect(c.verified).toBe(true);
        expect(c.sourceCount).toBe(2);
    });

    test('cluster is verified by votes >= 3 on its best segment', () => {
        const c = consensus.summarizeCluster([seg(10, 60, { source: 'user', votes: 3 })]);
        expect(c.verified).toBe(true);
    });

    test('a lone segment from one source with one vote is NOT verified, even with its stored verified flag', () => {
        const c = consensus.summarizeCluster([
            seg(75, 165, { source: 'external-source-d', votes: 1, verified: true })
        ]);
        expect(c.verified).toBe(false);
    });
});

describe('serving selection', () => {
    // The Dec 23, 2026 incident, in the exact shape it happened:
    // tt4574334:4:1 carried a lone ExternalSourceD import at 75-165 (stored
    // verified) and three agreeing imports at 530-590. Serving must
    // return the agreeing cluster and never the loner.
    const s4e1 = [
        seg(75, 165, { source: 'external-source-d', votes: 1, verified: true, videoId: 'tt4574334:4:1' }),
        seg(530, 580, { source: 'external-source', votes: 1, verified: true, videoId: 'tt4574334:4:1' }),
        seg(531, 580, { source: 'external-source-c', votes: 1, verified: true, videoId: 'tt4574334:4:1' }),
        seg(530, 590, { source: 'external-source', votes: 2, verified: true, videoId: 'tt4574334:4:1' })
    ];

    test('S4E1 regression: the agreeing cluster wins, the loner is not served', () => {
        const served = consensus.selectServedSegments(s4e1);
        expect(served).toHaveLength(3);
        expect(served.every(s => s.start >= 530)).toBe(true);
        expect(served.some(s => s.start === 75)).toBe(false);
    });

    test('a lone unverified segment still serves when it is the only data (coverage)', () => {
        const served = consensus.selectServedSegments([
            seg(10, 60, { source: 'user', videoId: 'tt1:1:1' })
        ]);
        expect(served).toHaveLength(1);
    });

    test('several unverified clusters: nothing serves, conflict is flagged', () => {
        const group = [
            seg(10, 60, { source: 'user-a', votes: 2 }),
            seg(12, 62, { source: 'user-a', votes: 1 }),
            seg(300, 360, { source: 'user-b', votes: 2 }),
            seg(302, 362, { source: 'user-b', votes: 2 })
        ];
        const analysis = consensus.analyzeGroup(group);
        expect(analysis.conflict).toBe(true);
        const { served } = consensus.selectServedForGroup(group);
        // Spec section 1 (see consensus.js): with several clusters and
        // none verified there is no consensus to trust, so nothing
        // serves; the conflict flag routes the group to the
        // exceptions queue instead of a top-support guess being served.
        expect(served).toHaveLength(0);
    });

    test('groups are keyed by label: an intro cluster never eats a credits cluster', () => {
        const served = consensus.selectServedSegments([
            seg(10, 60, { source: 'a', videoId: 'tt1:1:1' }),
            { start: 3000, end: 3300, label: 'Credits', source: 'b', votes: 1, videoId: 'tt1:1:1' }
        ]);
        expect(served).toHaveLength(2);
    });
});

describe('sanity holds', () => {
    test('intro longer than 240s is held', () => {
        expect(consensus.sanityViolation(seg(0, 250), null)).toBe('sanity:intro-duration');
    });
    test('intro shorter than 3s is held', () => {
        expect(consensus.sanityViolation(seg(10, 12), null)).toBe('sanity:intro-duration');
    });
    test('a normal intro passes', () => {
        expect(consensus.sanityViolation(seg(60, 150), null)).toBeNull();
    });
    test('recap starting after 60s is held', () => {
        expect(consensus.sanityViolation({ start: 90, end: 150, label: 'Recap' }, null)).toBe('sanity:recap-start');
        expect(consensus.sanityViolation({ start: 0, end: 45, label: 'Recap' }, null)).toBeNull();
    });
    test('credits before 70% of runtime are held when runtime is known', () => {
        expect(consensus.sanityViolation({ start: 100, end: 400, label: 'Credits' }, 3600)).toBe('sanity:credits-start');
        expect(consensus.sanityViolation({ start: 3400, end: 3590, label: 'Credits' }, 3600)).toBeNull();
    });
    test('credits rule is dormant without a runtime', () => {
        expect(consensus.sanityViolation({ start: 100, end: 400, label: 'Credits' }, null)).toBeNull();
    });
    test('end beyond runtime + 5s is held when runtime is known', () => {
        expect(consensus.sanityViolation(seg(3500, 3700), 3600)).toBe('sanity:end-beyond-runtime');
    });
    test('inverted segment is held', () => {
        expect(consensus.sanityViolation(seg(100, 100), null)).toBe('sanity:inverted');
    });
});

describe('source reputation tally', () => {
    test('segments in the winning cluster count as agreement', () => {
        const docs = [{
            fullId: 'tt1:1:1',
            segments: [
                seg(530, 580, { source: 'external-source' }),
                seg(531, 580, { source: 'external-source-c' }),
                seg(75, 165, { source: 'external-source-d' })
            ]
        }];
        const tally = consensus.tallyReputation(docs);
        const bySource = Object.fromEntries(tally.map(t => [t.source, t]));
        expect(bySource['external-source'].agreement).toBe(1);
        expect(bySource['external-source-c'].agreement).toBe(1);
        expect(bySource['external-source-d'].agreement).toBe(0);
        expect(bySource['external-source-d'].total).toBe(1);
    });

    test('deleted and quarantined segments do not count', () => {
        const docs = [{
            fullId: 'tt1:1:1',
            segments: [
                seg(10, 60, { source: 'a', deletedAt: '2026-01-01' }),
                seg(10, 60, { source: 'b', quarantined: true })
            ]
        }];
        expect(consensus.tallyReputation(docs)).toHaveLength(0);
    });
});

describe('nightly behavior rule', () => {
    test('flags high-serve low-skip entries only', () => {
        const flags = consensus.behaviorFlags([
            { key: 'a', serves: 100, skips: 5 },
            { key: 'b', serves: 100, skips: 50 },
            { key: 'c', serves: 49, skips: 0 },
            { key: 'd', serves: 50, skips: 4 }
        ]);
        expect(flags.map(f => f.key).sort()).toEqual(['a', 'd']);
        expect(flags[0].skipRate).toBeCloseTo(0.05);
    });
});

describe('skip-service integration (MODERATION_V2)', () => {
    let skipService;
    let skipRepository;

    const loadService = () => {
        jest.resetModules();
        skipRepository = require('../../src/repositories/skip.repository');
        return require('../../src/services/skip-service');
    };

    beforeEach(() => {
        jest.clearAllMocks();
        process.env.SOFT_DELETE_V2 = 'true';
        process.env.VALIDATION_V2 = 'true';
        process.env.MERGE_V2 = 'true';
    });

    afterEach(() => {
        delete process.env.MODERATION_V2;
    });

    const s4e1Doc = () => ({
        fullId: 'tt4574334:4:1',
        segments: [
            seg(75, 165, { source: 'external-source-d', votes: 1, verified: true }),
            seg(530, 580, { source: 'external-source', votes: 1, verified: true }),
            seg(531, 580, { source: 'external-source-c', votes: 1, verified: true }),
            seg(530, 590, { source: 'external-source', votes: 2, verified: true })
        ]
    });

    test('getSegments serves the agreeing cluster only when the flag is on', async () => {
        process.env.MODERATION_V2 = 'true';
        skipService = loadService();
        skipRepository.findByFullId.mockImplementation(async (id) =>
            id === 'tt4574334:4:1' ? s4e1Doc() : null);
        const served = await skipService.getSegments('tt4574334:4:1');
        expect(served).toHaveLength(1);
        expect(served[0].start).toBe(530);
        expect(served[0].end).toBe(590);
    });

    test('getSegments keeps legacy behavior when the flag is off', async () => {
        delete process.env.MODERATION_V2;
        skipService = loadService();
        skipRepository.findByFullId.mockImplementation(async (id) =>
            id === 'tt4574334:4:1' ? s4e1Doc() : null);
        const served = await skipService.getSegments('tt4574334:4:1');
        expect(served.some(s => s.start === 75)).toBe(true);
    });

    test('a held segment is invisible when the flag is on', async () => {
        process.env.MODERATION_V2 = 'true';
        skipService = loadService();
        const doc = s4e1Doc();
        doc.segments[1].held = true;
        doc.segments[2].held = true;
        doc.segments[3].held = true;
        skipRepository.findByFullId.mockImplementation(async (id) =>
            id === 'tt4574334:4:1' ? doc : null);
        const served = await skipService.getSegments('tt4574334:4:1');
        // Only the (unheld) loner remains; with the whole cluster held
        // it is the sole cluster and serves for coverage.
        expect(served).toHaveLength(1);
        expect(served[0].start).toBe(75);
    });

    test('intake: an over-long intro is stored held, a normal one is not', async () => {
        process.env.MODERATION_V2 = 'true';
        skipService = loadService();
        skipRepository.findOne.mockResolvedValue(null);
        let stored = null;
        skipRepository.addSegment.mockImplementation(async (fullId, segment) => { stored = segment; });

        await skipService.addSkipSegment('tt1234567:1:1', 0, 250, 'Intro', 'testuser');
        expect(stored.held).toBe(true);
        expect(stored.heldReason).toBe('sanity:intro-duration');

        stored = null;
        await skipService.addSkipSegment('tt1234567:1:1', 100, 160, 'Intro', 'testuser');
        expect(stored.held).toBeUndefined();
    });
});

describe('conflict resolution', () => {
    test('resolveConflict verifies the kept cluster and holds the losers', async () => {
        jest.resetModules();
        const skipRepository = require('../../src/repositories/skip.repository');
        const doc = {
            fullId: 'tt9999999:2:3',
            segments: [
                seg(100, 160, { source: 'a', votes: 2 }),
                seg(102, 162, { source: 'a', votes: 2 }),
                seg(500, 560, { source: 'b', votes: 2 }),
                seg(502, 562, { source: 'b', votes: 2 })
            ]
        };
        skipRepository.findByFullId.mockResolvedValue(doc);
        const moderationV2 = require('../../src/services/moderation-v2');
        const result = await moderationV2.resolveConflict({
            fullId: 'tt9999999:2:3', label: 'Intro',
            keep: { medianStart: 501, medianEnd: 561 }
        });
        expect(result.ok).toBe(true);
        expect(result.verifiedCount).toBe(2);
        expect(result.heldCount).toBe(2);
        expect(doc.segments[2].verified).toBe(true);
        expect(doc.segments[0].held).toBe(true);
        expect(doc.segments[0].heldReason).toBe('conflict-loser');
        expect(skipRepository.updateSegments).toHaveBeenCalled();
    });
});
