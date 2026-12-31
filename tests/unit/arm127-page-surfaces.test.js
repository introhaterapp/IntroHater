// Page surfaces (arm127, design audit section 2, 4.3, 5, 6):
// the homepage poster rail and recently timed rail, the
// integrations quote and GitHub card, the CTA beta caption, the
// weekly catalog sort, the show page pass (chip rail, phone
// stats grid, anime ID chips, sticky phone action, hero action
// legibility, stronger phone wash), the leaderboard avatars and
// podium, the contribute card merge and example, the review
// widening, legend move, and type floor, the profile sign-out
// and next actions, the API console sparkline and stacked key
// metadata, and the install cards and steppers. These tests pin
// the shipped source; the rendered side is proven in the
// after-arm127 renders.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const css = read('web/src/styles/global.css');
const indexAstro = read('web/src/pages/index.astro');
const showApp = read('web/src/islands/ShowApp.tsx');
const catalogApp = read('web/src/islands/CatalogApp.tsx');
const catalogRoute = read('src/routes/api.js');
const siteJs = read('web/public/js/site.js');
const leaderboardHtml = read('web/src/legacy/leaderboard.html');
const leaderboardJs = read('web/public/js/pages/leaderboard.js');
const contributeHtml = read('web/src/legacy/contribute.html');
const contributeJs = read('web/public/js/pages/contribute.js');
const reviewHtml = read('web/src/legacy/review.html');
const reviewJs = read('web/public/js/pages/review.js');
const profileHtml = read('web/src/legacy/profile.html');
const apiKeysJs = read('web/public/js/pages/api-keys.js');
const apiKeysRoute = read('src/routes/apiKeys.js');
const configureHtml = read('web/src/legacy/configure.html');

describe('arm127: homepage composition (audit section 2, roadmap 9)', () => {
    test('the most-covered poster rail sits between the steps and the integrations', () => {
        const steps = indexAstro.indexOf('How to start');
        const rail = indexAstro.indexOf('id="rail-covered"');
        const integrations = indexAstro.indexOf('aria-label="Integrations"');
        expect(steps).toBeGreaterThan(-1);
        expect(rail).toBeGreaterThan(steps);
        expect(integrations).toBeGreaterThan(rail);
        expect(css).toContain('.poster-rail');
        expect(css).toContain('.rail-tile');
    });

    test('the recently timed rail is fed by /api/activity (audit 4.3)', () => {
        expect(indexAstro).toContain('id="rail-recent"');
        expect(indexAstro).toContain("fetch('/api/activity')");
    });

    test('the maintainer quote is jonnypuma on Skippy, attributed and linked to the source comment', () => {
        expect(indexAstro).toContain('all 91 anime episodes I could compare matched the TVDB numbering');
        expect(indexAstro).toContain('jonnypuma, maintainer of the Skippy Kodi add-on');
        expect(indexAstro).toContain('https://github.com/jonnypuma/service.skippy/issues/6#issuecomment-8220650554');
    });

    test('the GitHub card joins the integrations grid', () => {
        expect(indexAstro).toContain('IntroHater on GitHub');
        expect(indexAstro).toContain('https://github.com/introhaterapp/IntroHater');
    });

    test('the reveal settles remaining sections shortly after load', () => {
        expect(siteJs).toContain("rootMargin: '0px 0px 20% 0px'");
        expect(siteJs).toContain('io.disconnect()');
    });
});

describe('arm129: CTA treatment (owner pick, supersedes arm127)', () => {
    test('the beta rides the button corner as a tag; the caption is the privacy line alone', () => {
        expect(indexAstro).not.toContain('beta-pill');
        expect(indexAstro).toContain('beta-corner-tag');
        expect(indexAstro).toContain('Your files never leave your device.');
        expect(indexAstro).not.toContain('Web player, in beta.');
        expect(indexAstro).toContain('hero-cta-note');
    });
});

describe('arm127: most skipped this week (audit 4.3)', () => {
    test('the catalog offers the sort and maps it to server column 3', () => {
        expect(catalogApp).toContain("label: 'Most skipped this week'");
        expect(catalogApp).toContain("weekly: ['3', 'desc']");
        expect(catalogRoute).toContain('sort = { weeklySkips: dir }');
    });
});

describe('arm127: show pages (audit sections 2 and 6)', () => {
    test('anime IDs render as a chip row, not a bulleted list', () => {
        expect(showApp).toContain('show-ids anime-ids');
        expect(showApp).not.toContain('<strong>Anime IDs</strong>');
    });

    test('the sticky phone action renders with a dismiss control', () => {
        expect(showApp).toContain('show-mobile-cta');
        expect(showApp).toContain('setCtaDismissed(true)');
        expect(css).toContain('.show-mobile-cta');
    });

    test('hero actions take a solid surface inside the hero', () => {
        expect(css).toContain('.show-hero .btn-secondary { background: var(--surface); }');
    });

    test('phone hero stats are a fixed two-by-two grid', () => {
        expect(css).toMatch(/@media \(max-width: 640px\)[\s\S]*?\.show-stats \{ display: grid; grid-template-columns: 1fr 1fr;/);
    });

    test('the season chips form a scrolling rail, not wrapped rows', () => {
        expect(css).toMatch(/\.ep-season-nav \{[^}]*flex-wrap: nowrap;[^}]*overflow-x: auto;/);
    });
});

describe('arm127: leaderboard (audit section 2)', () => {
    test('the explainer is one caption line', () => {
        const subtitles = leaderboardHtml.match(/page-hero-subtitle/g) || [];
        expect(subtitles.length).toBe(1);
        expect(leaderboardHtml).toContain('Segments are skip times a person');
    });

    test('rows carry initials avatars from the shared helper and podium classes', () => {
        expect(leaderboardJs).toContain('window.ihInitials');
        expect(leaderboardJs).toContain('lb-avatar');
        expect(leaderboardJs).toContain('podium-row podium-');
        expect(css).toContain('.lb-avatar');
        expect(css).toContain('tr.podium-1 .lb-avatar');
    });
});

describe('arm127: contribute (audit section 2)', () => {
    test('one card holds both panes behind tabs', () => {
        expect(contributeHtml).toContain('pane-tab');
        expect(contributeHtml).toContain('id="paneTabSearch"');
        expect(contributeHtml).toContain('id="paneTabMissing"');
        expect(contributeJs).toContain("show('missing')");
        // Both panes keep the ids the page script has always used.
        expect(contributeHtml).toContain('id="search-section"');
        expect(contributeHtml).toContain('id="worklist-section"');
    });

    test('the annotated example and the badges line are present', () => {
        expect(contributeHtml).toContain('What a good timing looks like');
        expect(contributeHtml).toContain('example-timing');
        expect(contributeHtml).toContain('earn badges on your');
    });
});

describe('arm127: review (audit section 2)', () => {
    test('the queue takes the standard container and the legend lives on the first card', () => {
        expect(css).toContain('.rq-list { max-width: var(--container);');
        expect(reviewJs).toContain('rq-card-legend');
        expect(reviewHtml).not.toContain('rq-legend');
    });

    test('the type floor is 13px on the queue text classes', () => {
        expect(css).toContain('.rq-cvotes { color: var(--muted); font-size: var(--fs-13); }');
        expect(css).toContain('.rq-own { margin-top: 10px; font-size: var(--fs-13); color: var(--muted); }');
        expect(css).toMatch(/\.tl-ticks \{[^}]*font-size: var\(--fs-13\);/);
    });
});

describe('arm127: profile (audit section 2)', () => {
    test('sign out is a routine action, and the page ends with next actions', () => {
        expect(profileHtml).not.toContain('btn-danger-ghost');
        expect(profileHtml).toContain('profile-next-actions');
        expect(profileHtml).toContain('Your API keys');
        expect(profileHtml).toContain('Review the queue');
        expect(profileHtml).toContain('Shows missing timings');
    });
});

describe('arm127: API console (audit section 2)', () => {
    test('the usage route returns a per-day series per key', () => {
        expect(apiKeysRoute).toContain('getDailyUsage');
        expect(apiKeysRoute).toContain('daily');
    });

    test('the console stacks key metadata and draws the sparkline', () => {
        expect(apiKeysJs).toContain('key-meta');
        expect(apiKeysJs).toContain('sparklineSvg');
        expect(apiKeysJs).toContain('calls in the last 30 days');
        expect(css).toContain('.api-key-item');
        expect(css).toContain('.usage-spark');
    });

    test('dashboard cards size to their content', () => {
        expect(css).toMatch(/\.dashboard-grid \{[^}]*align-items: start;/);
    });
});

describe('arm127: install (audit section 2)', () => {
    test('the ways are cards in a grid and stepped paths carry numbered steps', () => {
        expect(css).toMatch(/\.install-ways \{ display: grid; grid-template-columns: 1fr 1fr;/);
        expect(css).toContain('.install-steps');
        const steppers = configureHtml.match(/class="install-steps"/g) || [];
        expect(steppers.length).toBe(2);
    });
});

describe('arm127: pure helpers', () => {
    const mockCatalogRepository = {
        ensureInit: jest.fn().mockResolvedValue(),
        findByImdbId: jest.fn(),
        findShowMetaByImdbId: jest.fn(),
        searchTitles: jest.fn().mockResolvedValue([]),
        upsertCatalogEntry: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
        getCatalogData: jest.fn(),
        getCatalogStats: jest.fn()
    };
    jest.mock('../../src/repositories/catalog.repository', () => mockCatalogRepository);
    jest.mock('axios');

    test('sortByWeeklyCounts ranks by reported skips and keeps the base order on ties', () => {
        const catalogService = require('../../src/services/catalog');
        const items = [
            { imdbId: 'tt1', totalSegments: 500 },
            { imdbId: 'tt2', totalSegments: 900 },
            { imdbId: 'tt3', totalSegments: 100 },
            { imdbId: 'tt4', totalSegments: 50 }
        ];
        const counts = new Map([['tt3', 40], ['tt1', 40], ['tt2', 5]]);
        const out = catalogService.sortByWeeklyCounts(items, counts);
        // tt1 and tt3 tie at 40 and keep their base order; tt2
        // follows with 5; tt4 has none and lands last.
        expect(out.map((i) => i.imdbId)).toEqual(['tt1', 'tt3', 'tt2', 'tt4']);
        expect(catalogService.sortByWeeklyCounts(items, new Map()).map((i) => i.imdbId))
            .toEqual(['tt1', 'tt2', 'tt3', 'tt4']);
    });

    test('fillDailySeries fills quiet days and keeps the window length', () => {
        const { fillDailySeries } = require('../../src/services/apiKey');
        const now = new Date('2026-12-30T12:00:00Z');
        const out = fillDailySeries([{ _id: '2026-12-30', count: 7 }, { _id: '2026-12-28', count: 3 }], 5, now);
        expect(out.map((d) => d.date)).toEqual(['2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30']);
        expect(out.map((d) => d.count)).toEqual([0, 0, 3, 0, 7]);
    });
});
