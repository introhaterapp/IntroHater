// The leftover fix pass (arm133), approved by the owner after
// the Grok second pass over the design audit: the hero demo
// becomes a pressable skip timeline, phone show pages carry
// one Add a timing action instead of two, the catalog grid
// drops its leftover View button, the Recently timed rail
// groups by show, and the Stremio Enhanced registry listing
// is noted in the README and on the install page. The Grok
// claim about the install page layout (cards one per row in a
// narrow column) was checked against production renders and
// was not real (two-column grid, rows [1,1,2,2,2,1] across
// the groups, in the reading container arm125 assigned), so
// item 5 ships no layout change and pins nothing. These tests
// pin the shipped source; the rendered side is proven in the
// after-arm133 renders.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const indexAstro = read('web/src/pages/index.astro');
const css = read('web/src/styles/global.css');
const catalogApp = read('web/src/islands/CatalogApp.tsx');
const showApp = read('web/src/islands/ShowApp.tsx');
const configureHtml = read('web/src/legacy/configure.html');
const readme = read('README.md');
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

describe('arm133: the hero demo (superseded by arm139)', () => {
    // arm139 supersession: the owner called the interactive
    // model ugly and asked for a film again, so the demo this
    // block pinned is removed whole, markup, script, and
    // styles. The pins below hold the removal and the hero's
    // untouched remainder; the film's own pins live in
    // demo-video.test.js. The rest of arm133 (further down)
    // stands as shipped.
    test('the interactive demo is gone from the page and the sheet', () => {
        expect(indexAstro).not.toContain('skip-demo');
        expect(indexAstro).not.toContain('skipDemo');
        expect(css).not.toContain('.skip-demo');
        expect(css).not.toContain('.sd-');
    });

    test('the rest of the hero is untouched: headline, buttons, beta tag, caption, search', () => {
        expect(indexAstro).toContain('<h1>Skip the intro. Get to the show.</h1>');
        expect(indexAstro).toContain('beta-corner-tag');
        expect(indexAstro).toContain('<p class="hero-cta-note">Your files never leave your device.</p>');
        expect(indexAstro).toContain('data-ih-search');
    });
});

describe('arm133: one Add a timing action on a phone show page', () => {
    test('the sticky bar still ships, and the hero primary hides at phone widths only', () => {
        expect(showApp).toContain('show-mobile-cta');
        const phone = css.slice(css.indexOf('@media (max-width: 640px)'));
        expect(phone).toMatch(/\.show-hero \.show-cta-row \.btn-primary \{ display: none; \}/);
    });

    test('desktop keeps the hero row whole: the hide lives inside the phone block', () => {
        const base = css.slice(0, css.indexOf('@media (max-width: 640px)'));
        expect(base).not.toMatch(/\.show-hero \.show-cta-row \.btn-primary \{ display: none; \}/);
    });
});

describe('arm133: the catalog grid card is the link', () => {
    test('the grid card carries no View button', () => {
        expect(catalogApp).not.toContain('catalog-card-view');
        expect(css).not.toContain('.catalog-card-view');
    });

    test('the table view keeps its View button and the quick-look', () => {
        expect(catalogApp).toContain('onClick={() => openShow(row)}');
        expect(catalogApp).toMatch(/>\s*View\s*<\/button>/);
    });
});

describe('arm133: the Recently timed rail groups by show', () => {
    test('the rail script dedupes by show before it caps at twelve', () => {
        expect(indexAstro).toContain('seenShows[imdbId]');
        // arm136 supersession: the live refresh (item 3) rebuilt
        // the rail loader around a grouped array, so the cap is
        // now counted on grouped.length instead of a tiles
        // counter. The rule is unchanged: a show is deduped
        // before it can count toward the twelve.
        expect(indexAstro).toContain('if (grouped.length >= 12) return;');
        expect(indexAstro).not.toContain('.slice(0, 12)');
    });

    test('the rail names shows now, not episodes', () => {
        expect(indexAstro).toContain('aria-label="Recently timed shows"');
    });
});

describe('arm133: the Stremio Enhanced registry listing is on the record', () => {
    test('the README clients list names the registry', () => {
        expect(readme).toContain('Listed in the Stremio Enhanced plugin registry.');
        expect(readme).toContain('https://github.com/REVENGE977/stremio-enhanced-registry');
    });

    test('the install page Stremio Enhanced card notes the registry and links it', () => {
        expect(configureHtml).toContain('listed in the Stremio Enhanced plugin registry');
        expect(configureHtml).toContain('https://github.com/REVENGE977/stremio-enhanced-registry');
        expect(configureHtml).toContain('Plugin registry</a>');
    });
});

describe('arm133: the changelog entry', () => {
    test('the new entry leads, with the one New badge', () => {
        expect(changelog).toContain('december-30-2026-a-demo-that-demos');
        expect(changelog).toContain('A demo that demos');
        expect(changelog.match(/changelog-new/g)).toHaveLength(1);
        expect(changelog.indexOf('a-demo-that-demos')).toBeLessThan(changelog.indexOf('mark-timings-while-you-watch'));
    });
});
