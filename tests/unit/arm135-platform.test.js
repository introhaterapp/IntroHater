// The Astro platform pass (arm135): the changelog becomes a
// content collection (item 2), and the four checks that did not
// clear their bars are pinned as decisions so a later pass does
// not drift into them silently.
//
// Item 1 (astro:assets poster optimization) was NOT adopted:
// every poster surface builds its Metahub URL in client code at
// runtime from API data (catalog island, homepage rails, play
// grid, show island, the palette), and the share cards fetch
// posters in the Express service at request time. No poster
// exists at build time for astro:assets to process, so the
// config gains no image domains and no page gains an Image
// component for posters.
//
// Item 3 (Astro fonts) was NOT adopted: the feature is still
// experimental in Astro 5.16, and the current setup (arm108,
// arm130) serves the same self-hosted woff2 files, subset by
// unicode-range, from a versioned /fonts/fonts.css that the
// Express-served API docs also link. Equal-or-better on files,
// preload behavior, and rendering could not be shown.
//
// Item 4 (Astro CSP) was NOT adopted: the production policy is
// helmet's, set per response in server.js, with the play page's
// widened policy derived from it at request time. A build-time
// policy cannot express that derivation, cannot cover the
// Express surfaces, and would run as a second, intersecting
// policy wherever both applied.
//
// Item 5 (Actions, server islands) is assessment only in this
// release: the build is fully static (no adapter), so there is
// no Astro server runtime to host either; the write doors stay
// Express routes with their URLs, gates, and limiters as they
// are. These tests pin that no Actions or islands code shipped.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const contentConfig = read('web/src/content.config.ts');
const changelogPage = read('web/src/pages/changelog.astro');
const astroConfig = read('web/astro.config.mjs');
const baseLayout = read('web/src/layouts/BaseLayout.astro');
const serverJs = read('server.js');
const changelogDir = path.join(root, 'web/src/content/changelog');
const entryFiles = fs.readdirSync(changelogDir).filter((f) => f.endsWith('.md'));

describe('arm135: the changelog is a typed content collection (item 2)', () => {
    test('the collection is defined with the glob loader and the three fields', () => {
        expect(contentConfig).toContain("import { glob } from 'astro/loaders'");
        expect(contentConfig).toContain("base: './src/content/changelog'");
        expect(contentConfig).toContain('title: z.string()');
        expect(contentConfig).toContain('date: z.string()');
        expect(contentConfig).toContain('order: z.number()');
        expect(contentConfig).toContain('export const collections = { changelog }');
    });

    test('every entry is its own file with frontmatter, and orders are unique', () => {
        // arm143 supersession: the One Piece data entry added
        // entry 39, so the collection now holds 39 files,
        // orders 1 to 39.
        expect(entryFiles.length).toBe(39);
        const orders = entryFiles.map((f) => {
            const text = fs.readFileSync(path.join(changelogDir, f), 'utf8');
            expect(text).toMatch(/^title: ".+"$/m);
            expect(text).toMatch(/^date: ".+"$/m);
            const order = Number((text.match(/^order: (\d+)$/m) || [])[1]);
            expect(Number.isInteger(order)).toBe(true);
            return order;
        });
        expect(new Set(orders).size).toBe(39);
        expect(Math.max(...orders)).toBe(39);
        expect(Math.min(...orders)).toBe(1);
    });

    test('the newest entry leads the collection', () => {
        const top = entryFiles
            .map((f) => ({
                f,
                order: Number((fs.readFileSync(path.join(changelogDir, f), 'utf8')
                    .match(/^order: (\d+)$/m) || [])[1]),
            }))
            .sort((a, b) => b.order - a.order)[0];
        // arm135's entry led when it shipped; arm143's entry
        // (order 39) leads now, and the arm135 entry is still
        // in the collection behind it.
        expect(top.f).toBe('december-31-2026-one-piece-has-its-own-numbers.md');
        expect(entryFiles).toContain('december-31-2026-a-changelog-that-cannot-lose-its-past.md');
    });

    test('the page renders the collection in order, badge on the first entry only', () => {
        expect(changelogPage).toContain("getCollection('changelog')");
        expect(changelogPage).toContain('b.data.order - a.data.order');
        expect(changelogPage).toContain('<article class="changelog-entry" id={entry.id}>');
        expect(changelogPage).toContain('i === 0 && <span class="changelog-new">New</span>');
        expect(changelogPage).toContain('class="changelog-permalink"');
        // The hand-written entries are gone from the page source.
        expect(changelogPage).not.toContain('A lighter touch');
        expect(changelogPage).not.toContain('december-30-2026-a-demo-that-demos');
    });

    test('entry text renders as written: smart punctuation stays off', () => {
        expect(astroConfig).toContain('smartypants: false');
    });
});

describe('arm135: the checks that stayed checks (items 1, 3, 4, 5)', () => {
    test('item 1: no astro:assets poster pipeline was configured', () => {
        expect(astroConfig).not.toContain('images.metahub.space');
        expect(astroConfig).not.toMatch(/image:\s*{/);
        expect(astroConfig).not.toContain('remotePatterns');
    });

    test('item 3: fonts stay on the self-hosted stylesheet contract', () => {
        expect(baseLayout).toContain('/fonts/fonts.css?v=');
        const fontsCss = read('web/public/fonts/fonts.css');
        expect(fontsCss).toContain("font-family: 'Fraunces'");
        expect(fontsCss).toContain('Fraunces-900-latin.woff2');
        expect(astroConfig).not.toContain('experimental');
        expect(astroConfig).not.toContain('fonts:');
    });

    test('item 4: the CSP stays helmet-side, play derivation intact', () => {
        expect(serverJs).toContain('contentSecurityPolicy: {');
        expect(serverJs).toContain("scriptSrc: [\"'self'\", \"'unsafe-inline'\"");
        expect(serverJs).toContain('PLAY_CSP_OVERRIDES');
        expect(astroConfig).not.toContain('csp');
    });

    test('item 5: no adapter, no Actions, no server islands shipped', () => {
        expect(astroConfig).not.toContain('adapter');
        expect(astroConfig).not.toContain("output: 'server'");
        expect(astroConfig).not.toContain("output: 'hybrid'");
        expect(fs.existsSync(path.join(root, 'web/src/actions'))).toBe(false);
        expect(changelogPage).not.toContain('server:defer');
        expect(read('web/src/pages/index.astro')).not.toContain('server:defer');
    });
});
