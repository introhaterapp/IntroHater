// Modernization (arm128, design audit 4.1, 4.4, 4.7, 4.8,
// 4.9; roadmap items 8, 9 first half, and 10): the command
// palette over the v1 search, the "/" focus shortcut and the
// episode grid's arrow keys, per-show OG share cards with the
// show route's meta substitution, the homepage signed-in strip,
// the leaderboard's pinned your-rank row, and the play page's
// phone tab bar experiment. These tests pin the shipped source;
// the rendered side is proven in the after-arm128 renders. The
// audit's declines stay declined: no site-wide dark mode, no
// infinite scroll, no engagement mechanics ship here.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const css = read('web/src/styles/global.css');
const baseLayout = read('web/src/layouts/BaseLayout.astro');
const siteHeader = read('web/src/components/SiteHeader.astro');
const paletteJs = read('web/public/js/palette.js');
const indexAstro = read('web/src/pages/index.astro');
const playAstro = read('web/src/pages/play.astro');
const catalogApp = read('web/src/islands/CatalogApp.tsx');
const playerApp = read('web/src/player/App.tsx');
const coverageGrid = read('web/src/islands/CoverageGrid.tsx');
const leaderboardHtml = read('web/src/legacy/leaderboard.html');
const leaderboardJs = read('web/public/js/pages/leaderboard.js');
const serverJs = read('server.js');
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

describe('arm128: command palette (audit 4.1, roadmap 8)', () => {
    test('palette.js ships on every page through the base layout', () => {
        expect(baseLayout).toContain('/js/palette.js');
        expect(paletteJs).toContain('window.ihOpenPalette');
    });

    test('the header offers the palette in the desktop nav and the drawer', () => {
        const opens = siteHeader.split('data-ih-palette-open').length - 1;
        expect(opens).toBe(2);
        expect(siteHeader).toContain('header-search-btn');
        expect(siteHeader).toContain('drawer-search-btn');
        expect(paletteJs).toContain('[data-ih-palette-open]');
    });

    test('the palette searches shows through the v1 search resolver', () => {
        expect(paletteJs).toContain("'/api/v1/search?q='");
        expect(paletteJs).toContain('episodes timed');
        expect(paletteJs).toContain('Not timed yet');
    });

    test('the palette is keyboard-first and remembers recent picks locally', () => {
        expect(paletteJs).toContain('ArrowDown');
        expect(paletteJs).toContain('ArrowUp');
        expect(paletteJs).toContain('Escape');
        expect(paletteJs).toContain('ih-palette-recent-v1');
        expect(paletteJs).toContain('(e.metaKey || e.ctrlKey)');
    });

    test('the palette carries page and action entries', () => {
        for (const label of ['Watch in the player', 'Contribute a timing', 'Review queue', 'Get an API key']) {
            expect(paletteJs).toContain(label);
        }
        expect(paletteJs).toContain('Add a timing');
        expect(paletteJs).toContain('/contribute.html?imdb=');
    });
});

describe('arm128: keyboard navigation (audit 4.7)', () => {
    test('"/" focuses the page search field, and the fields are marked', () => {
        expect(paletteJs).toContain("e.key === '/'");
        expect(paletteJs).toContain('[data-ih-search]');
        expect(catalogApp).toContain('data-ih-search');
        expect(playerApp).toContain('data-ih-search');
        expect(indexAstro).toContain('data-ih-search');
    });

    test('arrow keys walk the episode grid', () => {
        expect(coverageGrid).toContain('onGridKeyDown');
        for (const key of ['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp', 'Home', 'End']) {
            expect(coverageGrid).toContain(key);
        }
        expect(coverageGrid).toContain("closest('.cov-grid')");
    });
});

describe('arm128: per-show share cards (audit 4.8, roadmap 9)', () => {
    test('the card route exists and falls back to the site card', () => {
        expect(serverJs).toContain("app.get('/og/show/:id.png'");
        expect(serverJs).toContain("require('./src/services/og-card')");
        expect(serverJs).toContain("res.redirect(302, '/og.png')");
    });

    test('the show route substitutes the show\u2019s own og tags into the shell', () => {
        expect(serverJs).toContain('showShellFor');
        expect(serverJs).toContain('https://introhater.com/og/show/${identity.canonicalId}.png');
        expect(serverJs).toContain('describeShow');
    });

    test('the card model states are honest', () => {
        const og = require('../../src/services/og-card');
        const carried = og.buildCardModel(
            { title: 'Frieren', canonicalId: 'tt22248376', imdbId: 'tt22248376', year: 2023, type: 'series' },
            { episodesTracked: 28, episodesWithTimings: 26, totalSegments: 122 });
        expect(carried.state).toBe('pct');
        expect(carried.pct).toBe(93);
        expect(carried.bigText).toBe('93%');
        expect(carried.detailLine).toContain('122 skip times');

        const movie = og.buildCardModel(
            { title: 'A Movie', canonicalId: 'tt0120737', imdbId: 'tt0120737', year: 2001, type: 'movie' },
            { episodesTracked: 0, episodesWithTimings: 0, totalSegments: 3 });
        expect(movie.state).toBe('count');
        expect(movie.bigText).toBe('3');

        const universeOnly = og.buildCardModel(
            { title: 'Hanya Kamu', canonicalId: 'tmdb:50000', imdbId: null, year: 2023, type: 'series' },
            null);
        expect(universeOnly.state).toBe('none');
        expect(universeOnly.bigText).toBe('Not timed yet');
        expect(og.describeShow({ title: 'Hanya Kamu', canonicalId: 'tmdb:50000', imdbId: null, type: 'series' }, null))
            .toContain('not timed yet');
    });

    test('title wrapping keeps two lines inside the card', () => {
        const og = require('../../src/services/og-card');
        const short = og.wrapTitle('Frieren');
        expect(short.lines).toHaveLength(1);
        const long = og.wrapTitle('The Lord of the Rings: The Fellowship of the Ring Extended Edition');
        expect(long.lines.length).toBeLessThanOrEqual(2);
        for (const line of long.lines) {
            expect(og.textWidthEm(line) * long.size).toBeLessThanOrEqual(716);
        }
    });

    test('the card fonts are bundled with their licenses', () => {
        for (const f of ['SourceSans3-Regular.ttf', 'SourceSans3-Semibold.ttf', 'SourceSans3-Black.ttf', 'IBMPlexMono-Medium.ttf', 'OFL-source-sans.txt', 'OFL-ibm-plex.txt']) {
            expect(fs.existsSync(path.join(root, 'src', 'assets', 'fonts', f))).toBe(true);
        }
    });
});

describe('arm128: the signed-in layer (audit 4.4, roadmap 10)', () => {
    test('the homepage strip ships hidden and empty, filled only for a session', () => {
        expect(indexAstro).toContain('id="memberStrip" hidden');
        expect(indexAstro).toContain("fetch('/api/stats/personal'");
        expect(indexAstro).toContain('Welcome back, ');
        expect(css).toContain('.member-strip[hidden] { display: none; }');
    });

    test('the leaderboard pin ships hidden and is filled from the personal stats', () => {
        expect(leaderboardHtml).toContain('id="yourRankPin"');
        expect(leaderboardHtml).toContain('hidden');
        expect(leaderboardJs).toContain('probeSessionRank');
        expect(leaderboardJs).toContain('renderYourPin');
        expect(leaderboardJs).toContain("'/api/stats/personal'");
        expect(css).toContain('.lb-pin');
        expect(css).toContain('position: sticky');
    });

    test('the session account matches its board row by the server\u2019s own shortening', () => {
        expect(leaderboardJs).toContain('formatContributorId');
        expect(leaderboardJs).toContain('user.userId === formatContributorId(mySession.userId)');
    });
});

describe('arm128: play page tab bar experiment (audit 4.9)', () => {
    test('the tab bar is on the play page with the audit\u2019s four tabs', () => {
        expect(playAstro).toContain('class="play-tabbar"');
        const order = ['/play.html', '/catalog.html', '/contribute.html', '/profile.html']
            .map((h) => playAstro.indexOf('href="' + h + '"', playAstro.indexOf('play-tabbar')));
        expect(order.every((i) => i > -1)).toBe(true);
        expect(order).toEqual([...order].sort((a, b) => a - b));
    });

    test('the bar is phone-only and the page pads for it', () => {
        expect(css).toContain('.play-tabbar { display: none; }');
        const mediaAt = css.indexOf('@media (max-width: 560px)', css.indexOf('.play-tabbar { display: none; }'));
        const barAt = css.indexOf('.play-tabbar {', mediaAt);
        expect(mediaAt).toBeGreaterThan(-1);
        expect(css.slice(barAt, barAt + 400)).toContain('position: fixed');
        expect(css).toContain('.section-play { padding-bottom: 84px; }');
    });
});

describe('arm128: the audit\u2019s declines stay declined', () => {
    test('no site-wide dark mode was built', () => {
        expect(css).not.toContain('prefers-color-scheme');
    });

    test('the changelog leads with the arm128 entry and one New badge', () => {
        expect(changelog).toContain('id="december-30-2026-search-from-anywhere"');
        expect(changelog.split('changelog-new').length - 1).toBe(1);
        expect(changelog.indexOf('december-30-2026-search-from-anywhere'))
            .toBeLessThan(changelog.indexOf('december-30-2026-every-page-earns-its-place'));
    });
});
