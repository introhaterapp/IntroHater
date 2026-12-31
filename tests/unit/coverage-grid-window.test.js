// Coverage grid season windowing (arm117): the grid used to slice
// the whole show at 500 episodes, which cut Bleach off partway
// through season 6 and One Piece far earlier. The helpers under
// test are the grid's own grouping and per-season window math,
// bundled from the island with esbuild (the conversion-attempt
// pattern): every episode the payload carries must stay reachable
// by expanding its season, while the first render stays bounded
// per season.
const path = require('path');
const fs = require('fs');
const os = require('os');
const outfile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ih-grid-')), 'grid.cjs');
require('esbuild').buildSync({
    entryPoints: [path.resolve(__dirname, '../../web/src/islands/CoverageGrid.tsx')],
    platform: 'node', bundle: true, outfile,
});
const {
    SEASON_WINDOW,
    groupIntoSeasons,
    seasonVisibleCount,
    COLLAPSE_SEASON_THRESHOLD,
    COLLAPSE_EPISODE_THRESHOLD,
    collapsesByDefault,
    defaultCollapsedSeasons,
} = require(outfile);

function modelsFor(sizes) {
    const models = [];
    sizes.forEach((count, i) => {
        for (let ep = 1; ep <= count; ep++) models.push({ season: i + 1, episode: ep });
    });
    return models;
}

describe('season windowing', () => {
    test('the window is a per-season step, not a show cap', () => {
        expect(SEASON_WINDOW).toBe(250);
        expect(seasonVisibleCount(0, 0)).toBe(0);
        expect(seasonVisibleCount(100, 0)).toBe(100);
        expect(seasonVisibleCount(250, 0)).toBe(250);
        expect(seasonVisibleCount(251, 0)).toBe(250);
        expect(seasonVisibleCount(251, 1)).toBe(251);
        expect(seasonVisibleCount(1100, 3)).toBe(1000);
        expect(seasonVisibleCount(1100, 4)).toBe(1100);
    });

    test('grouping keeps contiguous seasons together in order', () => {
        const seasons = groupIntoSeasons(modelsFor([3, 2, 4]));
        expect(seasons.map((s) => s.season)).toEqual([1, 2, 3]);
        expect(seasons.map((s) => s.eps.length)).toEqual([3, 2, 4]);
        // The component sorts before grouping; a non-contiguous
        // run is NOT merged, which is what makes the sort load-bearing.
        const split = groupIntoSeasons([{ season: 1 }, { season: 2 }, { season: 1 }]);
        expect(split).toHaveLength(3);
    });

    test('every episode is reachable at One Piece scale (4,006 episodes, 24 seasons)', () => {
        const sizes = [1100, ...Array.from({ length: 22 }, () => 126), 134];
        expect(sizes.reduce((a, b) => a + b, 0)).toBe(4006);
        const seasons = groupIntoSeasons(modelsFor(sizes));
        expect(seasons).toHaveLength(24);
        // First render: one window per season, no more.
        const initial = seasons.reduce((sum, s) => sum + seasonVisibleCount(s.eps.length, 0), 0);
        expect(initial).toBe(250 + 22 * 126 + 134);
        // Expanding each season reaches its full length, and the
        // reachable total is the whole show: nothing is cut off.
        let reachable = 0;
        for (const s of seasons) {
            const expansionsNeeded = Math.ceil(s.eps.length / SEASON_WINDOW) - 1;
            expect(seasonVisibleCount(s.eps.length, expansionsNeeded)).toBe(s.eps.length);
            reachable += seasonVisibleCount(s.eps.length, expansionsNeeded);
        }
        expect(reachable).toBe(4006);
    });
});

describe('long-show collapsing (arm121)', () => {
    test('the thresholds are strict: more than 8 seasons or more than 1,000 episodes', () => {
        expect(COLLAPSE_SEASON_THRESHOLD).toBe(8);
        expect(COLLAPSE_EPISODE_THRESHOLD).toBe(1000);
        expect(collapsesByDefault(8, 1000)).toBe(false);
        expect(collapsesByDefault(1, 12)).toBe(false);
        expect(collapsesByDefault(9, 90)).toBe(true);
        expect(collapsesByDefault(2, 1001)).toBe(true);
        expect(collapsesByDefault(8, 1001)).toBe(true);
    });

    test('just under the threshold, nothing starts collapsed', () => {
        const seasons = groupIntoSeasons(modelsFor([125, 125, 125, 125, 125, 125, 125, 125]));
        expect(seasons).toHaveLength(8);
        expect(defaultCollapsedSeasons(seasons, 1000)).toEqual({});
    });

    test('just over by seasons: first season expanded, the rest collapsed', () => {
        const seasons = groupIntoSeasons(modelsFor([10, 10, 10, 10, 10, 10, 10, 10, 10]));
        const collapsed = defaultCollapsedSeasons(seasons, 90);
        expect(collapsed[1]).toBeUndefined();
        expect(Object.keys(collapsed).map(Number).sort((a, b) => a - b)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
        expect(Object.values(collapsed).every((v) => v === true)).toBe(true);
    });

    test('just over by episodes: the second season collapses, the first does not', () => {
        const seasons = groupIntoSeasons(modelsFor([600, 600]));
        expect(defaultCollapsedSeasons(seasons, 1200)).toEqual({ 2: true });
    });

    test('chip-jump target: at One Piece scale every season but the first starts collapsed', () => {
        const sizes = [1100, ...Array.from({ length: 22 }, () => 126), 134];
        const seasons = groupIntoSeasons(modelsFor(sizes));
        const collapsed = defaultCollapsedSeasons(seasons, 4006);
        expect(Object.keys(collapsed)).toHaveLength(23);
        expect(collapsed[1]).toBeUndefined();
        expect(collapsed[24]).toBe(true);
    });
});
