// Serve info (arm107) — consensus.serveInfoForSegment.
//
// The two public fields on segment reads:
//   submissionCount  the segment's consensus cluster size (minimum 1)
//   confidence       clamp(0.5 + 0.2 if verified
//                          + clamp(0.05 * ballotNet, -0.2, +0.2)
//                          + min(0.05 * (submissionCount - 1), 0.25)
//                          - 0.1 * reportCount, 0, 1), two decimals
// with ballotNet excluding the automatic +1 (the triage definition).
// These tests pin every term of the formula, both caps, the floor,
// and the ceiling.

const consensus = require('../../src/services/consensus');

const seg = (overrides = {}) => ({
    start: 10, end: 40, label: 'Intro', votes: 1, verified: false,
    source: 'community', reportCount: 0, ...overrides
});
const clusterOf = (n, first) => {
    const members = [first];
    for (let i = 1; i < n; i++) members.push(seg({ start: 10 + i, end: 40 + i, source: 'other' + i }));
    return members;
};

describe('serveInfoForSegment — base and verified bump', () => {
    it('a lone unverified submission scores the 0.5 base with count 1', () => {
        const s = seg();
        expect(consensus.serveInfoForSegment(s, [s])).toEqual({ confidence: 0.5, submissionCount: 1 });
    });

    it('a lone verified segment scores 0.7', () => {
        const s = seg({ verified: true });
        expect(consensus.serveInfoForSegment(s, [s])).toEqual({ confidence: 0.7, submissionCount: 1 });
    });

    it('uses the passed cluster size as given; a missing or empty cluster counts as a singleton', () => {
        // The caller owns passing the segment's own cluster: the
        // service clusters the segment's document itself, or matches
        // a served (merged) segment to the stored cluster behind it.
        const s = seg();
        const cluster = clusterOf(4, seg({ source: 'x' }));
        expect(consensus.serveInfoForSegment(s, cluster).submissionCount).toBe(4);
        expect(consensus.serveInfoForSegment(s, []).submissionCount).toBe(1);
        expect(consensus.serveInfoForSegment(s, null).submissionCount).toBe(1);
        expect(consensus.serveInfoForSegment(s, undefined).submissionCount).toBe(1);
    });
});

describe('serveInfoForSegment — ballot term', () => {
    const withBallots = (values) => seg({
        votes: 1 + values.reduce((a, b) => a + b, 0),
        voters: values.map((value, i) => ({ by: 'v' + i, value }))
    });

    it('adds 0.05 per net ballot', () => {
        const s = withBallots([1, 1]);
        expect(consensus.serveInfoForSegment(s, [s]).confidence).toBe(0.6);
    });

    it('the automatic +1 in votes is not a ballot', () => {
        const s = seg({ votes: 9, votesBase: 9 });
        expect(consensus.serveInfoForSegment(s, [s]).confidence).toBe(0.5);
    });

    it('caps the ballot term at +0.2 however many ballots agree', () => {
        const s = withBallots([1, 1, 1, 1]);
        expect(consensus.serveInfoForSegment(s, [s]).confidence).toBe(0.7);
        const s2 = withBallots([1, 1, 1, 1, 1, 1, 1, 1]);
        expect(consensus.serveInfoForSegment(s2, [s2]).confidence).toBe(0.7);
    });

    it('subtracts for negative ballots, capped at -0.2', () => {
        const s = withBallots([-1, -1]);
        expect(consensus.serveInfoForSegment(s, [s]).confidence).toBe(0.4);
        const s2 = withBallots([-1, -1, -1, -1, -1, -1]);
        expect(consensus.serveInfoForSegment(s2, [s2]).confidence).toBe(0.3);
    });

    it('mixed ballots net out', () => {
        const s = withBallots([1, 1, -1]);
        expect(consensus.serveInfoForSegment(s, [s]).confidence).toBe(0.55);
    });
});

describe('serveInfoForSegment — cluster agreement term', () => {
    it('adds 0.05 per additional agreeing submission', () => {
        const s = seg();
        expect(consensus.serveInfoForSegment(s, clusterOf(2, s))).toEqual({ confidence: 0.55, submissionCount: 2 });
        expect(consensus.serveInfoForSegment(s, clusterOf(4, s))).toEqual({ confidence: 0.65, submissionCount: 4 });
    });

    it('caps the cluster term at +0.25', () => {
        const s = seg();
        expect(consensus.serveInfoForSegment(s, clusterOf(6, s)).confidence).toBe(0.75);
        expect(consensus.serveInfoForSegment(s, clusterOf(11, s))).toEqual({ confidence: 0.75, submissionCount: 11 });
    });
});

describe('serveInfoForSegment — reports, floor, ceiling, rounding', () => {
    it('subtracts 0.1 per report', () => {
        const s = seg({ reportCount: 2 });
        expect(consensus.serveInfoForSegment(s, [s]).confidence).toBe(0.3);
    });

    it('never goes below 0 however many reports land', () => {
        const s = seg({ reportCount: 9 });
        expect(consensus.serveInfoForSegment(s, [s]).confidence).toBe(0);
    });

    it('never exceeds 1 when every positive term maxes out', () => {
        const s = seg({
            verified: true,
            voters: [1, 1, 1, 1].map((value, i) => ({ by: 'v' + i, value }))
        });
        // 0.5 + 0.2 verified + 0.2 ballots + 0.25 cluster = 1.15 -> 1
        expect(consensus.serveInfoForSegment(s, clusterOf(6, s)).confidence).toBe(1);
    });

    it('combines all terms by the documented formula', () => {
        const s = seg({
            verified: true, reportCount: 1,
            voters: [{ by: 'a', value: 1 }, { by: 'b', value: 1 }]
        });
        // 0.5 + 0.2 + 0.1 ballots + 0.05 cluster(2) - 0.1 report = 0.75
        expect(consensus.serveInfoForSegment(s, clusterOf(2, s))).toEqual({ confidence: 0.75, submissionCount: 2 });
    });

    it('rounds to two decimals', () => {
        const s = seg({ voters: [{ by: 'a', value: 1 }] });
        const info = consensus.serveInfoForSegment(s, clusterOf(3, s));
        expect(info.confidence).toBe(0.65);
        expect(Number.isInteger(info.submissionCount)).toBe(true);
    });

    it('treats a missing or malformed reportCount as 0', () => {
        const s = seg({ reportCount: undefined });
        expect(consensus.serveInfoForSegment(s, [s]).confidence).toBe(0.5);
        const s2 = seg({ reportCount: 'x' });
        expect(consensus.serveInfoForSegment(s2, [s2]).confidence).toBe(0.5);
    });
});
