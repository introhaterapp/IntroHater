// Design audit motion, icons, and docs (arm126): the drawn icon
// set (audit 1.6), the branded API docs (audit 1.8, roadmap
// item 5), all of section 3 (one motion recipe for menus,
// modals, and the drawer; hover lift; stateful vote and submit
// feedback; skeletons; toasts in the family), the API page code
// treatment and the changelog touches from section 2, and the
// carried catalog table fix from arm125. These tests pin the
// shipped-source side; the rendered side is proven in the
// after-arm126 renders.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const css = read('web/src/styles/global.css');
const icons = read('web/public/icons.svg');
const toastJs = read('web/public/js/toast.js');
const navJs = read('web/public/js/nav.js');
const headerJs = read('web/public/js/header.js');
const headerAstro = read('web/src/components/SiteHeader.astro');
const indexAstro = read('web/src/pages/index.astro');
const configure = read('web/src/legacy/configure.html');
const reviewJs = read('web/public/js/pages/review.js');
const contributeJs = read('web/public/js/pages/contribute.js');
const profileJs = read('web/public/js/pages/profile.js');
const apiJs = read('web/public/js/pages/api.js');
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
const serverJs = read('server.js');
const catalogApp = read('web/src/islands/CatalogApp.tsx');

describe('arm126: the icon set (audit 1.6)', () => {
    test('one sprite carries the platform marks and the UI glyphs', () => {
        const ids = ['i-chrome', 'i-firefox', 'i-stremio', 'i-jellyfin', 'i-emby', 'i-kodi', 'i-mpv',
            'i-search', 'i-play', 'i-check', 'i-alert', 'i-info', 'i-close', 'i-key', 'i-chart',
            'i-book', 'i-code', 'i-external', 'i-download', 'i-user', 'i-eye', 'i-clock', 'i-plus'];
        ids.forEach((id) => {
            expect(icons).toContain('id="' + id + '"');
        });
    });
    test('every symbol is drawn at the one stroke weight in currentColor', () => {
        const symbols = icons.match(/<symbol[\s\S]*?<\/symbol>/g) || [];
        expect(symbols.length).toBeGreaterThanOrEqual(23);
        symbols.forEach((s) => {
            expect(s).toContain('stroke="currentColor"');
            expect(s).toContain('stroke-width="2"');
        });
    });
    test('the homepage platform pills carry their marks', () => {
        ['i-chrome', 'i-firefox', 'i-stremio', 'i-jellyfin', 'i-emby', 'i-kodi', 'i-mpv'].forEach((id) => {
            expect(indexAstro).toContain('/icons.svg#' + id);
        });
    });
    test('the install ways carry marks in their headings', () => {
        expect(configure).toContain('/icons.svg#i-jellyfin');
        expect(configure).toContain('/icons.svg#i-kodi');
        expect(configure).toContain('/icons.svg#i-emby');
    });
    test('toasts draw their type icons from the set, not text glyphs', () => {
        expect(toastJs).toContain("success: 'i-check'");
        expect(toastJs).toContain("warning: 'i-alert'");
        expect(toastJs).not.toContain("'✓'");
        expect(toastJs).not.toContain("'⚠'");
    });
});

describe('arm126: the motion kit (audit section 3)', () => {
    test('one recipe: fade plus rise keyframes at the house tokens', () => {
        expect(css).toContain('@keyframes ih-rise');
        expect(css).toContain('@keyframes ih-fade');
        expect(css).toMatch(/\.account-menu\.open \{ animation: ih-rise var\(--dur\) var\(--ease\) both; \}/);
        expect(css).toMatch(/\.modal\.active \{ animation: ih-fade var\(--dur\) var\(--ease\) both; \}/);
        expect(css).toMatch(/\.catalog-sort-menu \{ animation: ih-rise var\(--dur\) var\(--ease\) both; \}/);
    });
    test('the drawer is an overlay panel with a backdrop and a Close control', () => {
        expect(headerAstro).toContain('drawer-backdrop');
        expect(headerAstro).toContain('drawer-panel');
        expect(headerAstro).toContain('id="drawerClose"');
        expect(css).toMatch(/\.drawer \{ display: none; position: fixed; inset: 0; z-index: 70; \}/);
        expect(css).toContain('@keyframes ih-drawer-in');
        expect(navJs).toContain('scroll-locked');
    });
    test('the account menu and both dialogs close through the exit state', () => {
        expect(headerJs).toContain("classList.add('closing')");
        expect(contributeJs).toContain("classList.add('closing')");
        expect(profileJs).toContain("classList.add('closing')");
        expect(css).toMatch(/\.modal\.closing \{ animation: ih-fade-out var\(--dur\) var\(--ease\) both; \}/);
    });
    test('toasts take the family treatment: amber edge and house shadow', () => {
        expect(css).toMatch(/\.toast \{[^}]*border-left: 3px solid var\(--accent\)/);
        expect(css).toMatch(/\.toast \{[^}]*box-shadow: var\(--shadow\)/);
    });
    test('hover lift lands on the step cards, and rows take the edge treatment', () => {
        expect(css).toMatch(/\.step-card:hover \{ transform: translateY\(-2px\); \}/);
        expect(css).toMatch(/\.catalog-table tbody tr:hover \{ box-shadow: inset 3px 0 0 var\(--accent\); \}/);
    });
});

describe('arm126: stateful money actions (audit section 3)', () => {
    test('a vote carries pending and confirmed states, and the count ticks', () => {
        // arm134 supersession: the vote now paints both states
        // at click time (the instant-feedback optimistic paint);
        // the confirmed state is no longer reserved for the
        // server's answer. The choreography's pieces are the
        // same, asserted in their new exact form.
        expect(reviewJs).toContain("btn.classList.add('is-pending', 'is-confirmed')");
        expect(reviewJs).toContain("btn.classList.add('is-confirmed')");
        expect(reviewJs).toContain("cv.classList.add('tick')");
        expect(css).toContain('.rq-btn.is-confirmed');
        expect(css).toContain('@keyframes ih-tick');
        // The ballot itself is unchanged: same endpoint, same body.
        expect(reviewJs).toContain("'/api/v1/segments/' + encodeURIComponent(g.videoId) + '/vote'");
    });
    test('both submit buttons carry the pending state', () => {
        expect(contributeJs).toContain("btn.classList.add('is-pending')");
        expect(profileJs).toContain("btn.classList.add('is-pending')");
        expect(css).toContain('.btn.is-pending');
    });
});

describe('arm126: branded API docs (audit 1.8)', () => {
    test('the docs theme is the site system: paper, amber, Source Sans', () => {
        expect(serverJs).toContain('body { background: #f7f4ee; }');
        expect(serverJs).toContain('"Source Sans 3"');
        expect(serverJs).toContain('.btn.execute { background: #e3a93c');
        expect(serverJs).not.toContain('body { background: #121110; }');
    });
    test('the brand mark replaces the Swagger logo', () => {
        expect(serverJs).toContain('ih-brand');
        expect(serverJs).toContain('bimg.src = "/icon.svg"');
        expect(serverJs).toContain('customfavIcon');
        expect(serverJs).toContain('.topbar .ih-brand, .swagger-ui .topbar .ih-back { color: #1d1a16; }');
    });
});

describe('arm126: API page code treatment and changelog touches (audit section 2)', () => {
    test('the API page tokenizes its examples without changing their text', () => {
        expect(apiJs).toContain('function highlightCode(el)');
        expect(apiJs).toContain('tok-key');
        expect(apiJs).toContain('tok-str');
        expect(css).toContain('.api-code .tok-num');
    });
    test('every changelog entry has an anchor and a permalink; the latest is marked new', () => {
        // arm135 supersession: the article tags are rendered by
        // the page template from the collection, so the entry
        // count is pinned on the collection files and the
        // markup (one article per entry, permalink, the single
        // New badge on the first) on the template in `changelog`.
        const entryFiles = fs.readdirSync(path.join(root, 'web/src/content/changelog'))
            .filter((f) => f.endsWith('.md'));
        expect(entryFiles.length).toBeGreaterThanOrEqual(20);
        expect(changelog).toContain('<article class="changelog-entry" id={entry.id}>');
        expect(changelog).toContain('class="changelog-permalink"');
        expect(changelog).toContain('<span class="changelog-new">New</span>');
    });
});

describe('arm126: carried catalog table fix (from arm125)', () => {
    test('at phone widths the table lays out to the container width', () => {
        expect(css).toMatch(/@media \(max-width: 560px\) \{\s*\.catalog-table \{ table-layout: fixed; width: 100%; \}/);
        expect(css).toContain('.catalog-table td:nth-child(5) .btn');
    });
    test('the phone column widths ride on the colgroup, not the hidden header row', () => {
        expect(catalogApp).toContain('class="catalog-col-poster"');
        expect(catalogApp).toContain('class="catalog-col-action"');
        expect(css).toContain('.catalog-table col.catalog-col-action { width: 58px; }');
        expect(css).toContain('.catalog-table col.catalog-col-poster { width: 40px; }');
    });
    test('the table skeleton rows carry the poster shape', () => {
        expect(catalogApp).toContain('skl skeleton-poster');
        expect(css).toContain('.skeleton-poster { width: 40px; height: 60px; }');
    });
});
