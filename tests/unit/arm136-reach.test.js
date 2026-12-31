// The reach pass (arm136): episode deep links, typo-forgiving
// search with recent searches, live homepage updates, the
// accessibility pass, and native sharing.
//
// The search contract these tests pin, in the order the code
// applies it: exact titles, substring matches, and every ID
// form (IMDb, prefixed TMDB/TVDB, bare numbers, the universe
// fallback) behave exactly as they did before, in the same
// order. The fuzzy matcher (src/utils/title-fuzzy) only ever
// answers a search the exact machinery left empty, and only
// for queries that are not ID-shaped at all. Anything else
// would let a typo correction outrank a real answer.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const fuzzy = require('../../src/utils/title-fuzzy');

describe('arm136 fuzzy matcher (pure)', () => {
    const pool = [
        { title: 'Breaking Bad' },
        { title: 'The Office' },
        { title: 'Dark' },
        { title: "Frieren: Beyond Journey's End" },
        { title: 'Game of Thrones' },
        { title: '1917' },
    ];
    const titles = (q, limit = 5) => fuzzy.rankFuzzyTitles(pool, q, (d) => d.title, { limit }).map((h) => h.item.title);

    test('a dropped-letter typo finds the show', () => {
        expect(titles('brkng bad')[0]).toBe('Breaking Bad');
    });

    test('substituted and swapped letters still find the show', () => {
        expect(titles('breakimg bad')[0]).toBe('Breaking Bad');
        expect(titles('the ofice')[0]).toBe('The Office');
        expect(titles('game of throns')[0]).toBe('Game of Thrones');
        expect(titles('friern')[0]).toBe("Frieren: Beyond Journey's End");
    });

    test('every query token must find a partner', () => {
        expect(titles('breaking zzz')).toEqual([]);
        expect(titles('xyzqq')).toEqual([]);
    });

    test('a short or numeric-only query token cannot glue itself to a title', () => {
        expect(fuzzy.fuzzyTitleScore('ofice', 'Game of Thrones')).toBe(0);
        expect(fuzzy.fuzzyTitleScore('a', 'Dark')).toBe(0);
        expect(fuzzy.tokenScore('of', 'office')).toBe(0);
        expect(fuzzy.tokenScore('of', 'of')).toBe(1);
    });

    test('exact titles score 1 and rank first', () => {
        const hits = fuzzy.rankFuzzyTitles(pool, 'dark', (d) => d.title);
        expect(hits[0].item.title).toBe('Dark');
        expect(hits[0].score).toBe(1);
    });
});

// --- Service wiring, with the repository replaced by an
// in-memory fake that keeps the real semantics (substring
// title search, exact ID reads). ---
const DOCS = [
    { imdbId: 'tt0903747', title: 'Breaking Bad', year: '2008', episodes: { '1:1': {} }, poster: null },
    { imdbId: 'tt0386676', title: 'The Office', year: '2005', episodes: { '1:1': {} }, poster: null },
    { imdbId: 'tt5753856', title: 'Dark', year: '2017', episodes: { '1:1': {} }, poster: null },
    { imdbId: 'tt7918760', title: '1917', year: '2019', episodes: { '0:1': {} }, poster: null },
];

jest.mock('../../src/repositories/catalog.repository', () => ({
    ensureInit: jest.fn().mockResolvedValue(undefined),
    findByImdbId: jest.fn(async (id) => DOCS.find((d) => d.imdbId === id) || null),
    searchTitles: jest.fn(async (q, limit = 100) => DOCS
        .filter((d) => d.title.toLowerCase().includes(String(q).toLowerCase()))
        .sort((a, b) => a.title.localeCompare(b.title))
        .slice(0, limit)),
    listTitleIndex: jest.fn(async () => DOCS.map((d) => ({ imdbId: d.imdbId, title: d.title }))),
    getCatalogData: jest.fn(async (query, skip, limit, search = '') => {
        let items = DOCS.filter((d) => d.title && d.year && Object.keys(d.episodes || {}).length > 0);
        const total = items.length;
        if (query && query.imdbId && Array.isArray(query.imdbId.$in)) {
            items = items.filter((d) => query.imdbId.$in.includes(d.imdbId));
            return { items: items.slice(skip, skip + limit), total: DOCS.length, filteredTotal: items.length };
        }
        let filtered = items;
        if (search) {
            const needle = String(search).toLowerCase();
            filtered = items.filter((d) => d.title.toLowerCase().includes(needle) || d.imdbId.includes(needle));
        }
        return {
            items: filtered.slice().sort((a, b) => a.title.localeCompare(b.title)).slice(skip, skip + limit),
            total,
            filteredTotal: filtered.length,
        };
    }),
}));
jest.mock('../../src/services/external-id-map', () => ({
    // Unresolved by default: a prefixed form resolves to nothing
    // (the service reads a non-tt answer as no resolution), a
    // bare word is not the map's business at all.
    resolveReadId: jest.fn(async (id) => id),
}));
jest.mock('../../src/services/show-universe', () => ({
    getByImdb: jest.fn(() => null),
    getByTmdb: jest.fn(() => null),
    getByTvdb: jest.fn(() => null),
    ensureFresh: jest.fn(async () => {}),
}));
jest.mock('../../src/services/consensus', () => ({ selectServedSegments: (rows) => rows }));
jest.mock('../../src/utils/data-provider', () => ({ fetchMetadataFromProvider: jest.fn(async () => null) }));

const catalogService = require('../../src/services/catalog');

describe('arm136 searchCatalogTitles: the fuzzy fallback fires only on empty', () => {
    test('a typo with no substring match finds the show fuzzily', async () => {
        const out = await catalogService.searchCatalogTitles('brkng bad', 8);
        expect(out.map((d) => d.imdbId)).toEqual(['tt0903747']);
    });

    test('an exact title returns exactly the exact path result, nothing appended', async () => {
        const out = await catalogService.searchCatalogTitles('Breaking Bad', 8);
        expect(out.map((d) => d.imdbId)).toEqual(['tt0903747']);
    });

    test('a working substring query is unchanged', async () => {
        const out = await catalogService.searchCatalogTitles('the', 8);
        expect(out.map((d) => d.imdbId)).toEqual(['tt0386676']);
    });

    test('an IMDb ID answers from the ID path alone', async () => {
        const out = await catalogService.searchCatalogTitles('tt0903747', 8);
        expect(out.map((d) => d.imdbId)).toEqual(['tt0903747']);
    });

    test('a prefixed provider ID that resolves nowhere stays empty (no fuzzy rescue for ID forms)', async () => {
        const out = await catalogService.searchCatalogTitles('tmdb:999999', 8);
        expect(out).toEqual([]);
    });

    test('a bare number is an ID form, never a fuzzy query', async () => {
        const out = await catalogService.searchCatalogTitles('19177', 8);
        expect(out).toEqual([]);
        const exact = await catalogService.searchCatalogTitles('1917', 8);
        expect(exact.map((d) => d.imdbId)).toEqual(['tt7918760']);
    });

    test('a query with no plausible match stays empty', async () => {
        const out = await catalogService.searchCatalogTitles('zzzzqq', 8);
        expect(out).toEqual([]);
    });
});

describe('arm136 getCatalogData: the catalog listing fallback', () => {
    test('a typo search lists the closest show instead of the empty state', async () => {
        const out = await catalogService.getCatalogData(1, 25, 'brkng bad', { title: 1 });
        expect(out.filteredTotal).toBe(1);
        expect(Object.keys(out.media)).toEqual(['tt0903747']);
        expect(out.total).toBe(DOCS.length);
    });

    test('a working search is untouched', async () => {
        const out = await catalogService.getCatalogData(1, 25, 'Breaking', { title: 1 });
        expect(out.filteredTotal).toBe(1);
        expect(Object.keys(out.media)).toEqual(['tt0903747']);
    });

    test('an ID-shaped search never reaches the fuzzy fallback', async () => {
        const out = await catalogService.getCatalogData(1, 25, '19177', { title: 1 });
        expect(out.filteredTotal).toBe(0);
        expect(Object.keys(out.media)).toEqual([]);
    });
});

describe('arm136 client wiring (pins)', () => {
    const showApp = read('web/src/islands/ShowApp.tsx');
    const grid = read('web/src/islands/CoverageGrid.tsx');
    const liveStats = read('web/src/islands/LiveStats.tsx');
    const home = read('web/src/pages/index.astro');
    const siteJs = read('web/public/js/site.js');
    const paletteJs = read('web/public/js/palette.js');
    const catalogApp = read('web/src/islands/CatalogApp.tsx');
    const contributeJs = read('web/public/js/pages/contribute.js');
    const apiRoute = read('src/routes/api.js');
    const catalogSvc = read('src/services/catalog.js');

    test('deep links: the show island parses s and e and hands them to the grid', () => {
        expect(showApp).toContain("params.get('s')");
        expect(showApp).toContain("params.get('e')");
        expect(showApp).toContain('deepLink={deepLink}');
        expect(grid).toContain('deepAppliedRef');
        expect(grid).toContain('is-deeplink');
        expect(grid).toContain('scrollIntoView');
        // The collapse and the season window both give way.
        expect(grid).toContain('[model.season]: false');
        expect(grid).toContain('Math.floor(idx / SEASON_WINDOW)');
    });

    test('the /api/search local leg gains the same fallback, after the ranking', () => {
        const fuzzyLeg = apiRoute.indexOf('fuzzySearchCatalogTitles');
        const ranking = apiRoute.indexOf('rankByTitleQuery(merged, query');
        expect(fuzzyLeg).toBeGreaterThan(-1);
        expect(ranking).toBeGreaterThan(-1);
        expect(fuzzyLeg).toBeGreaterThan(ranking);
        expect(catalogSvc).toContain('providerIds === null');
        expect(catalogSvc).toContain('searchProviderIds === null');
    });

    test('recent searches: one local store, three recording surfaces, palette and catalog display', () => {
        expect(siteJs).toContain("var KEY = 'ih-recent-searches-v1'");
        expect(siteJs).toContain('window.ihRecentSearches = { list: list, add: add, remove: remove, clear: clear }');
        expect(siteJs).toContain("form.hero-search");
        expect(paletteJs).toContain('Recent searches');
        expect(paletteJs).toContain('palette-recent-remove');
        expect(paletteJs).toContain('ihRecentSearches.add(lastQuery)');
        expect(catalogApp).toContain('catalog-recents');
        expect(catalogApp).toContain('recent-chip-remove');
        expect(contributeJs).toContain('ihRecentSearches.add(q)');
    });

    test('live updates: both homepage surfaces poll only while visible', () => {
        expect(liveStats).toContain("document.visibilityState === 'visible'");
        expect(liveStats).toContain('setInterval');
        expect(liveStats).toContain('is-updated');
        // arm141 supersession: the arm134 count-up roll was
        // removed, so its once-only guard went with it; the
        // polling itself is unchanged.
        expect(liveStats).not.toContain('rolledRef');
        expect(home).toContain('recentSig');
        expect(home).toContain('rail-refresh');
        expect(home).toContain("document.visibilityState === 'visible'");
        // The arm133 grouping survives the refresh path.
        expect(home).toContain('seenShows[imdbId]');
    });

    test('native sharing: the helper prefers the share sheet and falls back to a copied link', () => {
        expect(siteJs).toContain('window.ihShare = function (data)');
        expect(siteJs).toContain('navigator.share');
        expect(siteJs).toContain('clipboard.writeText');
        expect(showApp).toContain('ihShare');
        expect(showApp).toMatch(/>\s*Share\s*<\/button>/);
    });
});

describe('arm136 accessibility pass (pins and measurements)', () => {
    const css = read('web/src/styles/global.css');
    const layout = read('web/src/layouts/BaseLayout.astro');

    function lum(hex) {
        const c = hex.replace('#', '');
        const f = (i) => {
            const v = parseInt(c.substr(i, 2), 16) / 255;
            return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * f(0) + 0.7152 * f(2) + 0.0722 * f(4);
    }
    function ratio(a, b) {
        const hi = Math.max(lum(a), lum(b));
        const lo = Math.min(lum(a), lum(b));
        return (hi + 0.05) / (lo + 0.05);
    }

    test('the measured contrast facts the pass rests on', () => {
        // The brand amber as text fails on both light grounds.
        expect(ratio('#e3a93c', '#f7f4ee')).toBeLessThan(2);
        expect(ratio('#e3a93c', '#ffffff')).toBeLessThan(2.2);
        // The text amber clears the 3:1 non-text bar on both.
        expect(ratio('#b97f14', '#f7f4ee')).toBeGreaterThanOrEqual(3);
        expect(ratio('#b97f14', '#ffffff')).toBeGreaterThanOrEqual(3);
        // Ink on the brand amber (the button pairing) is sound.
        expect(ratio('#1d1a16', '#e3a93c')).toBeGreaterThanOrEqual(4.5);
        // The brand amber on a near-black ground is sound.
        expect(ratio('#e3a93c', '#121110')).toBeGreaterThanOrEqual(4.5);
    });

    test('focus indicators on light surfaces use the text amber; the brand values are untouched', () => {
        expect(css).toContain(':focus-visible { outline: 2px solid var(--accent-text); outline-offset: 3px; }');
        expect(css).toContain('.cov-cell.is-open { outline: 2px solid var(--accent-text); outline-offset: 2px; }');
        expect(css).toContain('.palette-input-row:focus-within { border-bottom-color: var(--accent-text); }');
        expect(css).toContain('--accent: #e3a93c;');
        expect(css).toContain('--accent-text: #b97f14;');
        // arm136 as shipped: the one remaining brand-amber
        // text color on a site surface was the demo's Run
        // button, on the dark screen. arm139 supersession: the
        // demo is gone, Run button with it, so the count is
        // now zero: no brand amber as text anywhere in the
        // sheet, which is the arm136 rule holding at full
        // strength. (Declaration-boundary match, so
        // border-color and border-top-color declarations do
        // not count.)
        const occurrences = css.match(/(^|[;{\n]\s*)color: var\(--accent\)/gm) || [];
        expect(occurrences.length).toBe(0);
        expect(css).not.toContain('.sd-run {');
    });

    test('the skip link is first in the body and its target takes focus', () => {
        const bodyAt = layout.indexOf('<body');
        const skipAt = layout.indexOf('class="skip-link"');
        const headerAt = layout.indexOf('<SiteHeader />');
        expect(skipAt).toBeGreaterThan(bodyAt);
        expect(skipAt).toBeLessThan(headerAt);
        expect(layout).toContain('<div class="page-main" id="main" tabindex="-1">');
    });

    test('the only outline suppression left is the palette input, with its designed replacement', () => {
        const suppressions = css.match(/outline: none/g) || [];
        expect(suppressions.length).toBe(1);
        expect(css).toContain('.palette-panel .palette-input:focus { outline: none; }');
    });
});

describe('arm136 changelog entry', () => {
    test('the reach entry exists at the top order', () => {
        const entry = read('web/src/content/changelog/december-31-2026-a-longer-reach.md');
        expect(entry).toContain('title: "A longer reach"');
        expect(entry).toContain('order: 32');
        expect(entry).not.toContain('—');
    });
});
