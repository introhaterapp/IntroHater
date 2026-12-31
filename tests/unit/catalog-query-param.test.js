// Homepage search hand-off (arm118): the homepage hero search
// submits to /catalog.html?q=<term> and the catalog opens with
// that search already run. queryFromSearch is the pure parser
// behind it, bundled from its module with esbuild; the astro
// and label pins cover the two ends of the same fix (the form
// that produces ?q= and the stat label that keeps the two
// catalog numbers from being conflated).
const path = require('path');
const fs = require('fs');
const os = require('os');
const outfile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ih-q-')), 'q.cjs');
require('esbuild').buildSync({
    entryPoints: [path.resolve(__dirname, '../../web/src/islands/catalogQuery.ts')],
    platform: 'node', bundle: true, outfile,
});
const { queryFromSearch } = require(outfile);

describe('queryFromSearch', () => {
    test('reads the q parameter', () => {
        expect(queryFromSearch('?q=Frieren')).toBe('Frieren');
        expect(queryFromSearch('?q=tt0903747')).toBe('tt0903747');
        expect(queryFromSearch('?q=The%20Office')).toBe('The Office');
        expect(queryFromSearch('?page=2&q=Bleach')).toBe('Bleach');
    });

    test('missing or empty input reads as no search', () => {
        expect(queryFromSearch('')).toBe('');
        expect(queryFromSearch('?page=2')).toBe('');
        expect(queryFromSearch('?q=')).toBe('');
    });
});

describe('homepage search surfaces', () => {
    const astro = fs.readFileSync(path.resolve(__dirname, '../../web/src/pages/index.astro'), 'utf8');
    const liveStats = fs.readFileSync(path.resolve(__dirname, '../../web/src/islands/LiveStats.tsx'), 'utf8');

    test('the hero carries a search form into the catalog', () => {
        expect(astro).toContain('class="hero-search"');
        expect(astro).toContain('action="/catalog.html"');
        expect(astro).toContain('name="q"');
    });

    test('the homepage stat says what the catalog counts differently', () => {
        // The hero number is every tracked show; the catalog
        // counts shows with at least one indexed episode. The
        // label carries the distinction (arm118).
        expect(liveStats).toContain('Shows tracked');
    });
});
