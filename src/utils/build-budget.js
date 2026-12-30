// Budget guard for builders that replace a derived collection
// wholesale (the ID map bakes are the model case). A build's output
// must stay proportionate to the source set it was derived from:
// the Dec 29 2026 external ID bake wrote the full 412,677-row
// cross-reference before the intersect existed and filled the
// database in a single refresh. The per-builder floors already
// refuse builds that come out too SMALL (a broken download); this
// is the other side of the same check, refusing builds that come
// out too BIG. Throwing keeps the previous data in place, and the
// callers log the refusal the same way they log a floor trip.

function assertBuildWithinBudget({ label, built, source, maxPerSource }) {
    const limit = Math.max(1, Math.floor(source * maxPerSource));
    if (built > limit) {
        throw new Error(
            `${label} build produced ${built} entries from a source set of ${source}, `
            + `above the ${maxPerSource}x budget of ${limit}; keeping the previous data`
        );
    }
    return built;
}

module.exports = { assertBuildWithinBudget };
