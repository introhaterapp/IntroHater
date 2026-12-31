// Design audit components and composition (arm125): the shared
// component layer (audit 1.7), one page-header pattern at two
// sanctioned widths (audit 1.9), the catalog poster grid
// (roadmap item 3, section 2 Catalog), and the play page's
// app-mode header (roadmap item 4). The audit found the player
// shipping its own component system beside the site's (a beige
// search input that existed nowhere else, pill-default radii),
// three pages deviating from the header pattern, a catalog with
// no poster view and a native sort select, and a landing-page
// hero on the page people open to watch. These tests pin the
// shipped-source side; the rendered side is proven in the
// after-arm125 renders.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const css = read('web/src/styles/global.css');
const playerCss = read('web/src/player/player.css');
const catalogApp = read('web/src/islands/CatalogApp.tsx');
const playAstro = read('web/src/pages/play.astro');
// arm135 supersession: the changelog is a content collection
// now (web/src/content/changelog, one markdown file per entry,
// rendered by web/src/pages/changelog.astro). `changelog` here
// is the collection in display order (highest order first),
// each file headed by the anchor id it renders with, followed
// by the page template, so the pins below keep covering the
// same facts against the new source.
const changelog = (() => {
    const dir = path.join(root, 'web/src/content/changelog');
    const parsed = fs.readdirSync(dir)
        .filter((f) => f.endsWith('.md'))
        .map((f) => {
            const text = fs.readFileSync(path.join(dir, f), 'utf8');
            const order = Number((text.match(/^order: (\d+)$/m) || [])[1] || 0);
            return { id: f.replace(/\.md$/, ''), order, text };
        })
        .sort((a, b) => b.order - a.order);
    return parsed.map((e) => 'id="' + e.id + '"\n' + e.text).join('\n')
        + '\n' + read('web/src/pages/changelog.astro');
})();
const apiRoute = read('src/routes/api.js');
const catalogService = read('src/services/catalog.js');
const skipService = read('src/services/skip-service.js');
const contribute = read('web/src/legacy/contribute.html');
const profile = read('web/src/legacy/profile.html');
const apiKeys = read('web/src/legacy/api-keys.html');
const configure = read('web/src/legacy/configure.html');
const stremio = read('web/src/legacy/stremio.html');

describe('arm125: shared component layer (audit 1.7)', () => {
    test('the player carries the site component tokens at the same values', () => {
        expect(playerCss).toMatch(/--radius:\s*12px/);
        expect(playerCss).toMatch(/--radius-sm:\s*8px/);
        expect(playerCss).toMatch(/--radius-pill:\s*999px/);
        expect(playerCss).toMatch(/--btn-h:\s*44px/);
        expect(playerCss).toMatch(/--shadow:\s*0 12px 40px rgba\(29, 26, 22, 0\.12\)/);
        expect(css).toMatch(/--radius:\s*12px/);
        expect(css).toMatch(/--btn-h:\s*44px/);
    });

    test('the player input takes the site treatment, not the beige panel fill', () => {
        const m = playerCss.match(/\.ihp input\[type="text"\][^{]*\{[^}]*\}/);
        expect(m).not.toBeNull();
        expect(m[0]).toMatch(/background:\s*var\(--panel\)/);
        expect(m[0]).not.toMatch(/var\(--panel2\)/);
        expect(m[0]).toMatch(/border-radius:\s*var\(--radius\)/);
        expect(m[0]).toMatch(/min-height:\s*var\(--btn-h\)/);
        expect(m[0]).toMatch(/padding:\s*10px 12px/);
    });

    test('the player button takes the site radius and height, not the pill default', () => {
        const m = playerCss.match(/\.ihp \.btn \{[^}]*\}/);
        expect(m).not.toBeNull();
        expect(m[0]).toMatch(/border-radius:\s*var\(--radius\)/);
        expect(m[0]).toMatch(/min-height:\s*var\(--btn-h\)/);
        expect(m[0]).not.toMatch(/border-radius:\s*999px/);
    });

    test('player cards, pills, and panels consume the shared tokens', () => {
        expect(playerCss).toMatch(/\.ihp \.posterTile \{[^}]*border-radius:\s*var\(--radius\)/);
        expect(playerCss).toMatch(/\.ihp \.posterTile:hover \{[^}]*box-shadow:\s*var\(--shadow\)/);
        expect(playerCss).toMatch(/\.ihp \.pill \{[^}]*border-radius:\s*var\(--radius-pill\)/);
        expect(playerCss).toMatch(/\.ihp \.modal \{[^}]*border-radius:\s*var\(--radius\)/);
        expect(playerCss).toMatch(/\.ihp \.iconBtn \{[^}]*border-radius:\s*var\(--radius-sm\)/);
    });

    test('the toolbar shares one height and reads as one strip', () => {
        expect(playerCss).toMatch(/\.ihp \.topbar \.btn,\s*\.ihp \.topbar \.pill \{\s*min-height:\s*var\(--btn-h\)/);
        expect(playerCss).toMatch(/\.ihp \.topbar \{\s*border-bottom:\s*1px solid var\(--border\)/);
        expect(playerCss).not.toMatch(/min-height:\s*42px/);
    });
});

describe('arm125: one header pattern, two widths (audit 1.9)', () => {
    test('the reading width is a token and the only second width', () => {
        expect(css).toMatch(/--container-reading:\s*760px/);
        expect(css).toMatch(/\.container-reading \{ max-width: var\(--container-reading\); \}/);
        // arm127 (design audit section 2, Review) deliberately
        // superseded the reading width for the review queue: the
        // queue takes the standard container now. The token and
        // the reading container themselves are unchanged.
        expect(css).toMatch(/\.rq-list \{ max-width: var\(--container\)/);
    });

    test('the profile page lost its third width and its centered hero', () => {
        expect(css).not.toMatch(/\.container-profile \{ max-width: 880px \}/);
        expect(profile).not.toMatch(/page-hero text-center/);
        expect(profile).toMatch(/<p class="eyebrow">Profile<\/p>/);
    });

    test('contribute and the API console carry the standard header pattern', () => {
        expect(contribute).toMatch(/<p class="eyebrow">Contribute<\/p>\s*<h1 class="page-hero-title">Contribute<\/h1>/);
        expect(apiKeys).toMatch(/<p class="eyebrow">Developers<\/p>/);
        expect(apiKeys).toMatch(/<h1 class="page-hero-title">API Console<\/h1>/);
        expect(apiKeys).toMatch(/<p class="page-hero-subtitle">Manage your developer keys and track usage\.<\/p>/);
        expect(apiKeys).not.toMatch(/section-header-lg/);
    });

    test('install sits at the reading width and stremio at the content width', () => {
        expect(configure).toMatch(/class="container container-reading"/);
        expect(stremio).toMatch(/class="container"/);
        expect(stremio).not.toMatch(/max-w-600/);
    });
});

describe('arm125: catalog poster grid (roadmap 3, section 2)', () => {
    test('the grid is the default view and the choice is remembered', () => {
        expect(catalogApp).toMatch(/useState<'grid' \| 'table'>/);
        expect(catalogApp).toMatch(/localStorage\.getItem\('ih-catalog-view'\)/);
        expect(catalogApp).toMatch(/localStorage\.setItem\('ih-catalog-view', v\)/);
        expect(catalogApp).toMatch(/class="catalog-grid"/);
        expect(catalogApp).toMatch(/class="catalog-card"/);
    });

    test('the native sort select is retired for a designed menu over the same orderings', () => {
        expect(catalogApp).not.toMatch(/<select/);
        expect(catalogApp).toMatch(/role="listbox"/);
        // The same four orderings the retired select offered:
        // title ascending, most segments, newest year, oldest year.
        expect(catalogApp).toMatch(/\{ key: 'title', label: 'Title A to Z' \}/);
        expect(catalogApp).toMatch(/\{ key: 'segments', label: 'Most segments' \}/);
        expect(catalogApp).toMatch(/\{ key: 'newest', label: 'Newest first' \}/);
        expect(catalogApp).toMatch(/\{ key: 'oldest', label: 'Oldest first' \}/);
    });

    test('coverage figures come from the one derivation, served in the row payload', () => {
        expect(skipService).toMatch(/async function getCoverageForShows/);
        expect(skipService).toMatch(/getCoverageForShows,/);
        expect(apiRoute).toMatch(/getCoverageForShows/);
        expect(apiRoute).toMatch(/universeRow/);
        expect(catalogService).toMatch(/universeOnly: true/);
        expect(catalogApp).toMatch(/function CoverageBar/);
        expect(catalogApp).toMatch(/\{coverage\.episodesWithTimings\.toLocaleString\('en-US'\)\} of \{coverage\.episodesTracked\.toLocaleString\('en-US'\)\} episodes timed/);
    });

    test('the count caption is accurate when a universe row is in the results', () => {
        // arm125 dropped the qualifier rather than claim it
        // falsely. arm131 supersedes that wording (recorded
        // supersession): dropping it still left "of N shows"
        // counting the universe row among the timed shows, so
        // the caption is now one strictly true sentence per
        // case, pinned in full in the arm131 suite.
        expect(catalogApp).toMatch(/with no indexed episodes yet/);
        expect(catalogApp).toMatch(/shows with at least one indexed episode/);
    });

    test('the grid cards carry the play grid card language and the phone table drops its header band', () => {
        expect(css).toMatch(/\.catalog-card:hover \{\s*transform: translateY\(-2px\)/);
        expect(css).toMatch(/\.catalog-card:hover \{[^}]*box-shadow: var\(--shadow\)/);
        expect(css).toMatch(/\.cov-bar \{/);
        expect(css).toMatch(/@media \(max-width: 560px\)[\s\S]*?\.catalog-table thead \{\s*position: absolute/);
    });
});

describe('arm125: play page app header (roadmap 4)', () => {
    test('the play page uses the compact app hero', () => {
        expect(playAstro).toMatch(/class="section section-play"/);
        expect(playAstro).toMatch(/class="page-hero page-hero-app"/);
        expect(css).toMatch(/\.page-hero-app \.page-hero-title \{ font-size: var\(--fs-28\)/);
        expect(css).toMatch(/\.page-hero-app \.page-hero-subtitle \{[^}]*white-space: nowrap/);
        expect(css).toMatch(/@media \(max-width: 640px\) \{\s*\.page-hero-app \.eyebrow \{ display: none; \}/);
    });

    test('the changelog records the release in plain language', () => {
        expect(changelog).toMatch(/One design, everywhere/);
    });
});
