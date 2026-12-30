// Community-signal triage (arm106) — consensus.triageForSegment.
//
// The score orders the admin pending queue for DISPLAY ONLY; it
// never feeds serving or verification. These tests pin the
// formula and each component:
//   score = ballotNet + agreeing + 2*verifiedAgreeing
//           + reputation - 2*reports
// with ballotNet excluding the automatic +1 every submission
// starts with, agreement measured by the codebase's own cluster
// definition, reputation gated at the intake evidence bar
// (REPUTATION_MIN_SEGMENTS = 20), and soft-deleted segments never
// counting as agreement.

const consensus = require('../../src/services/consensus');

const seg = (overrides = {}) => ({
    start: 10, end: 40, label: 'Intro', votes: 1, verified: false,
    source: 'community', reportCount: 0, ...overrides
});

describe('triageForSegment — ballots', () => {
    it('an unexamined submission nets zero: the automatic +1 is not a ballot', () => {
        const s = seg({ votes: 1 });
        const t = consensus.triageForSegment(s, [s], null);
        expect(t.ballotNet).toBe(0);
        expect(t.ballots).toBe(0);
        expect(t.votes).toBe(1);
        expect(t.score).toBe(0);
    });

    it('sums per-voter ballots, up and down', () => {
        const s = seg({
            votes: 2, votesBase: 1,
            voters: [{ by: 'a', value: 1 }, { by: 'b', value: 1 }, { by: 'c', value: -1 }]
        });
        const t = consensus.triageForSegment(s, [s], null);
        expect(t.ballotNet).toBe(1);
        expect(t.ballots).toBe(3);
        expect(t.score).toBe(1);
    });

    it('a legacy votesBase with no ballots still nets zero', () => {
        const s = seg({ votes: 5, votesBase: 5 });
        const t = consensus.triageForSegment(s, [s], null);
        expect(t.ballotNet).toBe(0);
        expect(t.votes).toBe(5);
        expect(t.score).toBe(0);
    });
});

describe('triageForSegment — cluster agreement', () => {
    it('counts an unverified peer in the same cluster once', () => {
        const mine = seg();
        const peer = seg({ start: 12, end: 42, source: 'aniskip' });
        const t = consensus.triageForSegment(mine, [mine, peer], null);
        expect(t.agreeing).toBe(1);
        expect(t.verifiedAgreeing).toBe(0);
        expect(t.score).toBe(1);
    });

    it('counts a verified peer double-weighted: agreeing + 2*verifiedAgreeing', () => {
        const mine = seg();
        const peer = seg({ start: 11, end: 41, verified: true, source: 'theintrodb' });
        const t = consensus.triageForSegment(mine, [mine, peer], null);
        expect(t.agreeing).toBe(1);
        expect(t.verifiedAgreeing).toBe(1);
        expect(t.score).toBe(3);
    });

    it('does not count a segment outside the cluster tolerance', () => {
        const mine = seg();
        const far = seg({ start: 100, end: 130 });
        const t = consensus.triageForSegment(mine, [mine, far], null);
        expect(t.agreeing).toBe(0);
        expect(t.score).toBe(0);
    });

    it('does not count a same-timing segment of a different label', () => {
        const mine = seg();
        const otherLabel = seg({ label: 'Outro' });
        const t = consensus.triageForSegment(mine, [mine, otherLabel], null);
        expect(t.agreeing).toBe(0);
    });

    it('never counts a soft-deleted peer', () => {
        const mine = seg();
        const deleted = seg({ start: 11, end: 41, verified: true, deletedAt: '2026-12-29T00:00:00.000Z' });
        const t = consensus.triageForSegment(mine, [mine, deleted], null);
        expect(t.agreeing).toBe(0);
        expect(t.verifiedAgreeing).toBe(0);
    });

    it('a soft-deleted segment itself earns no agreement', () => {
        const mine = seg({ deletedAt: '2026-12-29T00:00:00.000Z' });
        const peer = seg({ start: 11, end: 41, verified: true });
        const t = consensus.triageForSegment(mine, [mine, peer], null);
        expect(t.agreeing).toBe(0);
        expect(t.verifiedAgreeing).toBe(0);
    });
});

describe('triageForSegment — source reputation', () => {
    const lone = () => { const s = seg(); return [s, [s]]; };

    it('is zero with no stored reputation', () => {
        const [s, arr] = lone();
        expect(consensus.triageForSegment(s, arr, null).reputation).toBe(0);
    });

    it('is zero below the 20-segment evidence bar, however good the rate', () => {
        const [s, arr] = lone();
        const t = consensus.triageForSegment(s, arr, { source: 'community', total: 19, agreed: 19, agreement: 1 });
        expect(t.reputation).toBe(0);
        expect(t.score).toBe(0);
    });

    it('maps the agreement rate to -2..+2 at and above the bar', () => {
        const [s, arr] = lone();
        expect(consensus.triageForSegment(s, arr, { total: 20, agreed: 20, agreement: 1 }).reputation).toBe(2);
        expect(consensus.triageForSegment(s, arr, { total: 20, agreed: 0, agreement: 0 }).reputation).toBe(-2);
        expect(consensus.triageForSegment(s, arr, { total: 40, agreed: 20, agreement: 0.5 }).reputation).toBe(0);
        expect(consensus.triageForSegment(s, arr, { total: 40, agreed: 30, agreement: 0.75 }).reputation).toBe(1);
        expect(consensus.triageForSegment(s, arr, { total: 40, agreed: 10, agreement: 0.25 }).reputation).toBe(-1);
    });

    it('is zero when the stored rate is null', () => {
        const [s, arr] = lone();
        expect(consensus.triageForSegment(s, arr, { total: 30, agreed: 0, agreement: null }).reputation).toBe(0);
    });
});

describe('triageForSegment — reports and the combined score', () => {
    it('penalizes each report by 2', () => {
        const s = seg({ reportCount: 2 });
        const t = consensus.triageForSegment(s, [s], null);
        expect(t.reports).toBe(2);
        expect(t.score).toBe(-4);
    });

    it('combines every component by the formula', () => {
        const mine = seg({
            votes: 3, votesBase: 1,
            voters: [{ by: 'a', value: 1 }, { by: 'b', value: 1 }],
            source: 'theintrodb'
        });
        const verifiedPeer = seg({ start: 11, end: 41, verified: true, source: 'aniskip' });
        const rep = { source: 'theintrodb', total: 40, agreed: 30, agreement: 0.75 };
        const t = consensus.triageForSegment(mine, [mine, verifiedPeer], rep);
        expect(t).toEqual({
            score: 2 + 1 + 2 * 1 + 1 - 0,
            ballotNet: 2,
            ballots: 2,
            votes: 3,
            agreeing: 1,
            verifiedAgreeing: 1,
            reputation: 1,
            reports: 0
        });
        expect(t.score).toBe(6);
    });
});
