const { assertBuildWithinBudget } = require('../../src/utils/build-budget');

describe('build budget guard', () => {
    it('passes a build proportionate to its source set', () => {
        expect(assertBuildWithinBudget({ label: 'x', built: 19251, source: 8670, maxPerSource: 8 })).toBe(19251);
        expect(assertBuildWithinBudget({ label: 'x', built: 5848, source: 30000, maxPerSource: 1 })).toBe(5848);
    });

    it('refuses a build that dwarfs its source set, keeping previous data', () => {
        // The arm109 shape: the full cross-reference against the
        // shows actually carried.
        expect(() => assertBuildWithinBudget({ label: 'external ID dataset', built: 412677, source: 8670, maxPerSource: 8 }))
            .toThrow(/above the 8x budget/);
        expect(() => assertBuildWithinBudget({ label: 'external ID dataset', built: 412677, source: 8670, maxPerSource: 8 }))
            .toThrow(/keeping the previous data/);
    });

    it('treats the exact limit as within budget and one over as refused', () => {
        expect(assertBuildWithinBudget({ label: 'x', built: 800, source: 100, maxPerSource: 8 })).toBe(800);
        expect(() => assertBuildWithinBudget({ label: 'x', built: 801, source: 100, maxPerSource: 8 })).toThrow();
    });
});
