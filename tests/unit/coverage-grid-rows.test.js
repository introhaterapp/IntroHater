// Episode detail row order (arm118): the detail under an
// expanded episode used to list its segments in store order,
// which put a late Credits ahead of an early Intro on real
// episodes (Frieren S1E4 read Credits, Intro, Outro). Rows
// with times now sort by start; rows without times (pending
// labels) keep their relative order after the timed rows.
// episodeModel is bundled from the island with esbuild, the
// coverage-grid-window pattern.
const path = require('path');
const fs = require('fs');
const os = require('os');
const outfile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ih-rows-')), 'grid.cjs');
require('esbuild').buildSync({
    entryPoints: [path.resolve(__dirname, '../../web/src/islands/CoverageGrid.tsx')],
    platform: 'node', bundle: true, outfile,
});
const { episodeModel } = require(outfile);

function epWith(overrides) {
    return Object.assign({
        videoId: 'tt0000000:1:4', season: 1, episode: 4,
        live: [], inReview: [], unverified: [], missing: [],
    }, overrides || {});
}

describe('episode detail row order', () => {
    test('timed rows sort by start, first skip first', () => {
        const segByVideo = new Map([['tt0000000:1:4', [
            { label: 'Credits', start: 1460, end: 1550, verified: true },
            { label: 'Intro', start: 0, end: 90, verified: true },
        ]]]);
        const model = episodeModel('tt0000000', epWith({ unverified: ['Outro'], missing: ['Recap', 'Preview'] }), segByVideo);
        expect(model.rows.map((r) => r.label)).toEqual(['Intro', 'Credits', 'Outro']);
        expect(model.missing).toEqual(['Recap', 'Preview']);
    });

    test('untimed rows keep their relative order after the timed rows', () => {
        const segByVideo = new Map([['tt0000000:1:4', [
            { label: 'Credits', start: 1460, end: 1550, verified: true },
        ]]]);
        const model = episodeModel('tt0000000', epWith({ live: ['Preview'], unverified: ['Intro', 'Outro'] }), segByVideo);
        expect(model.rows.map((r) => r.label)).toEqual(['Credits', 'Preview', 'Intro', 'Outro']);
    });

    test('an episode with no served segments keeps its label order', () => {
        const model = episodeModel('tt0000000', epWith({ live: ['Intro'], inReview: ['Recap'] }), new Map());
        expect(model.rows.map((r) => r.label)).toEqual(['Intro', 'Recap']);
        expect(model.rows.every((r) => typeof r.start !== 'number')).toBe(true);
    });
});
