// Review ballots (Loop 12 F05): applyVote keeps one ballot per voter,
// recomputes the total from the legacy base plus current ballots, and
// lets a voter change their mind without stacking.
jest.mock('../../src/services/mongodb', () => ({
    getCollection: jest.fn(async () => { throw new Error('no db in tests'); })
}));

const skipService = require('../../src/services/skip-service');

describe('applyVote', () => {
    it('seeds votesBase from the legacy count on first ballot', () => {
        const seg = { votes: 3 };
        const total = skipService.applyVote(seg, 'voter-a', 1);
        expect(total).toBe(4);
        expect(seg.votesBase).toBe(3);
        expect(seg.voters).toHaveLength(1);
    });

    it('does not stack a second ballot from the same voter', () => {
        const seg = { votes: 0 };
        skipService.applyVote(seg, 'voter-a', 1);
        const total = skipService.applyVote(seg, 'voter-a', 1);
        expect(total).toBe(1);
        expect(seg.voters).toHaveLength(1);
    });

    it('lets a voter flip their ballot', () => {
        const seg = { votes: 0 };
        skipService.applyVote(seg, 'voter-a', 1);
        const total = skipService.applyVote(seg, 'voter-a', -1);
        expect(total).toBe(-1);
    });

    it('sums distinct voters', () => {
        const seg = { votes: 2 };
        skipService.applyVote(seg, 'voter-a', 1);
        skipService.applyVote(seg, 'voter-b', -1);
        expect(skipService.applyVote(seg, 'voter-c', 1)).toBe(3);
    });
});
