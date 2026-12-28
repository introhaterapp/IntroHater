// Moderation V2 policy resolution (POLICY.md): the pure decision
// rules for the exceptions queue — conflict resolution by support
// ratio, trusted-source backing, and overlap; held-segment
// rejection of the impossible and the redundant, and approval of
// the sole plausible candidate. DB wiring is exercised by the
// dry-run pass against production-shaped data, not here.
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
jest.mock('../../src/services/mongodb', () => ({
    connect: jest.fn().mockResolvedValue(null),
    getCollection: jest.fn().mockResolvedValue(null),
    close: jest.fn().mockResolvedValue()
}));

jest.mock('../../src/config/upstream', () => {
    const actual = jest.requireActual('../../src/config/upstream');
    return {
        ...actual,
        SOURCE_TAXONOMY: ['alpha-source', 'gamma-source', 'auto-import', 'beta-source', 'omega-source', 'kappa-source', 'community', 'device', 'api'],
        AUTOMATED_SOURCES: ['omega-source', 'importer', 'fallback', 'chapter', 'chapter-bot', 'kappa-source', 'dump', 'alpha-source'],
        TRUSTED_SOURCES: ['alpha-source', 'gamma-source', 'auto-import', 'beta-source', 'omega-source', 'kappa-source']
    };
});
const {
    trustedSources,
    decideConflict,
    decideHeld,
    formatLog
} = require('../../src/services/moderation-resolve');

const cluster = (support, sources, medianStart, medianEnd) => ({
    support, sources, medianStart, medianEnd,
    sourceCount: sources.length, votes: 0, verified: false, segments: []
});

describe('trustedSources', () => {
    test('keeps only sources at or above 85 percent agreement', () => {
        const trusted = trustedSources([
            { source: 'kappa-source', agreement: 0.9308 },
            { source: 'omega-source', agreement: 0.85 },
            { source: 'alpha-source', agreement: 0.8499 },
            { source: 'empty', agreement: null },
            { source: 'user', agreement: 0.6795 }
        ]);
        expect([...trusted].sort()).toEqual(['kappa-source', 'omega-source']);
    });

    test('empty report means no trusted sources', () => {
        expect(trustedSources([]).size).toBe(0);
        expect(trustedSources(null).size).toBe(0);
    });
});

describe('decideConflict', () => {
    const trusted = new Set(['kappa-source', 'omega-source', 'beta-source', 'device']);

    test('support at exactly 2x the runner-up resolves for the winner', () => {
        const d = decideConflict([
            cluster(200, ['user'], 530, 590),
            cluster(100, ['community'], 75, 165)
        ], trusted);
        expect(d.action).toBe('resolve');
        expect(d.rule).toBe('conflict-support-2x');
        expect(d.keep.medianStart).toBe(530);
    });

    test('support above 2x resolves even when the runner-up is trusted-backed', () => {
        const d = decideConflict([
            cluster(300, ['user'], 530, 590),
            cluster(100, ['kappa-source'], 75, 165)
        ], trusted);
        expect(d.action).toBe('resolve');
        expect(d.rule).toBe('conflict-support-2x');
        expect(d.keep.medianStart).toBe(530);
    });

    test('only the runner-up trusted-backed resolves for the runner-up', () => {
        const d = decideConflict([
            cluster(150, ['user'], 530, 590),
            cluster(100, ['kappa-source'], 75, 165)
        ], trusted);
        expect(d.action).toBe('resolve');
        expect(d.rule).toBe('conflict-reputation');
        expect(d.keep.medianStart).toBe(75);
    });

    test('only the winner trusted-backed resolves for the winner by reputation', () => {
        const d = decideConflict([
            cluster(150, ['omega-source'], 530, 590),
            cluster(100, ['user'], 75, 165)
        ], trusted);
        expect(d.action).toBe('resolve');
        expect(d.rule).toBe('conflict-reputation');
        expect(d.keep.medianStart).toBe(530);
    });

    test('both backed and far apart stays ambiguous', () => {
        const d = decideConflict([
            cluster(150, ['kappa-source'], 530, 590),
            cluster(100, ['beta-source'], 75, 165)
        ], trusted);
        expect(d.action).toBe('leave');
        expect(d.rule).toBe('conflict-ambiguous');
    });

    test('top two overlapping by more than half the smaller span resolves for the winner', () => {
        const d = decideConflict([
            cluster(150, ['user'], 530, 590),
            cluster(100, ['community'], 545, 600)
        ], trusted);
        expect(d.action).toBe('resolve');
        expect(d.rule).toBe('conflict-overlap');
        expect(d.keep.medianStart).toBe(530);
    });

    test('slight overlap and no other rule stays ambiguous', () => {
        const d = decideConflict([
            cluster(150, ['user'], 0, 90),
            cluster(100, ['community'], 60, 150)
        ], trusted);
        expect(d.action).toBe('leave');
        expect(d.rule).toBe('conflict-ambiguous');
    });

    test('fewer than two clusters is stale, not a decision', () => {
        expect(decideConflict([cluster(100, ['user'], 0, 90)], trusted).rule).toBe('conflict-stale');
        expect(decideConflict([], trusted).rule).toBe('conflict-stale');
    });
});

describe('decideHeld', () => {
    const ctx = (over = {}) => ({ liveGroupCount: 1, serving: [], runtime: null, ...over });

    test('impossible segments are rejected', () => {
        expect(decideHeld({ start: 100, end: 100, label: 'Intro' }, ctx()).rule).toBe('held-impossible');
        expect(decideHeld({ start: 100, end: 90, label: 'Intro' }, ctx()).rule).toBe('held-impossible');
        expect(decideHeld({ start: 0, end: 0.5, label: 'Intro' }, ctx()).rule).toBe('held-impossible');
        expect(decideHeld({ start: 0, end: 601, label: 'Intro' }, ctx()).rule).toBe('held-impossible');
        expect(decideHeld({ start: 100, end: 100, label: 'Intro' }, ctx()).action).toBe('reject');
    });

    test('a serving segment within 10 seconds makes the held one redundant', () => {
        const d = decideHeld(
            { start: 530, end: 590, label: 'Intro' },
            ctx({ liveGroupCount: 2, serving: [{ start: 532, end: 588 }] })
        );
        expect(d.action).toBe('reject');
        expect(d.rule).toBe('held-redundant');
    });

    test('a serving segment far away is not redundancy', () => {
        const d = decideHeld(
            { start: 530, end: 590, label: 'Intro' },
            ctx({ liveGroupCount: 2, serving: [{ start: 75, end: 165 }] })
        );
        expect(d.action).toBe('leave');
        expect(d.rule).toBe('held-has-alternatives');
    });

    test('sole plausible intro is approved without a runtime', () => {
        const d = decideHeld({ start: 530, end: 590, label: 'Intro' }, ctx());
        expect(d.action).toBe('approve');
        expect(d.rule).toBe('held-sole-plausible');
    });

    test('sole intro outside the duration bounds stays held', () => {
        expect(decideHeld({ start: 0, end: 300, label: 'Intro' }, ctx()).rule).toBe('held-implausible');
        expect(decideHeld({ start: 0, end: 2, label: 'Intro' }, ctx()).rule).toBe('held-implausible');
    });

    test('sole intro starting past 25 percent of a known runtime stays held', () => {
        const d = decideHeld({ start: 900, end: 990, label: 'Intro' }, ctx({ runtime: 2700 }));
        expect(d.action).toBe('leave');
        expect(d.rule).toBe('held-implausible');
    });

    test('sole recap inside 5-180 seconds is approved, outside stays held', () => {
        expect(decideHeld({ start: 10, end: 100, label: 'Recap' }, ctx()).action).toBe('approve');
        expect(decideHeld({ start: 10, end: 210, label: 'Recap' }, ctx()).rule).toBe('held-implausible');
    });

    test('credits and outro need a runtime to judge placement', () => {
        expect(decideHeld({ start: 2500, end: 2600, label: 'Credits' }, ctx()).rule).toBe('held-no-runtime');
        expect(decideHeld({ start: 2500, end: 2600, label: 'Outro' }, ctx()).rule).toBe('held-no-runtime');
    });

    test('credits starting after 70 percent of a known runtime are approved', () => {
        expect(decideHeld({ start: 2500, end: 2600, label: 'Credits' }, ctx({ runtime: 3000 })).action).toBe('approve');
        expect(decideHeld({ start: 1000, end: 1100, label: 'Credits' }, ctx({ runtime: 3000 })).rule).toBe('held-implausible');
    });

    test('labels without an approve rule stay held', () => {
        const d = decideHeld({ start: 0, end: 30, label: 'Preview' }, ctx());
        expect(d.action).toBe('leave');
        expect(d.rule).toBe('held-no-approve-rule');
    });

    test('a plausible segment with alternatives stays held', () => {
        const d = decideHeld({ start: 530, end: 590, label: 'Intro' }, ctx({ liveGroupCount: 3 }));
        expect(d.action).toBe('leave');
        expect(d.rule).toBe('held-has-alternatives');
    });
});

describe('formatLog', () => {
    test('renders counts, actions, and grouped leaves', () => {
        const out = formatLog({
            summary: {
                ts: new Date('2026-12-24T00:00:00Z'), dryRun: true,
                resolvedConflicts: 1, heldApproved: 2, heldRejected: 3,
                leftAmbiguous: 4, leftHeld: 5,
                trustedSources: ['kappa-source'], warnings: []
            },
            actions: [
                { kind: 'conflict', fullId: 'tt1:1:1', label: 'Intro', action: 'resolve', rule: 'conflict-support-2x', keepStart: 530, keepEnd: 590 },
                { kind: 'held', fullId: 'tt2:1:1', label: 'Intro', index: 0, start: 0, end: 0, action: 'reject', rule: 'held-impossible' }
            ],
            leaves: [
                { kind: 'conflict', fullId: 'tt3:1:1', label: 'Intro', action: 'leave', rule: 'conflict-ambiguous' }
            ]
        });
        expect(out).toContain('dry run');
        expect(out).toContain('conflicts resolved 1, held approved 2, held rejected 3');
        expect(out).toContain('rule conflict-support-2x');
        expect(out).toContain('conflict-ambiguous: 1');
    });
});
