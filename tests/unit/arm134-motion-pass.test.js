// The motion pass (arm134): six owner-specified
// micro-interactions plus prefetch. The owner's specs are the
// contract: every animation 300ms or less, everything off
// under prefers-reduced-motion, graceful fallback to the
// previous behavior where a browser cannot do a feature, no
// Astro client router, no endpoint or payload changes, and
// the arm114 vote gate and arm132 Live Mark behavior
// unchanged. These tests pin the shipped source; the rendered
// and interacted side is proven in the after-arm134 renders
// and the scripted interaction run.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const css = read('web/src/styles/global.css');
const playerCss = read('web/src/player/player.css');
const siteJs = read('web/public/js/site.js');
const reviewJs = read('web/public/js/pages/review.js');
const contributeJs = read('web/public/js/pages/contribute.js');
const headerJs = read('web/public/js/header.js');
const paletteJs = read('web/public/js/palette.js');
const indexAstro = read('web/src/pages/index.astro');
const showAstro = read('web/src/pages/show.astro');
const catalogApp = read('web/src/islands/CatalogApp.tsx');
const showApp = read('web/src/islands/ShowApp.tsx');
const coverageGrid = read('web/src/islands/CoverageGrid.tsx');
const liveStats = read('web/src/islands/LiveStats.tsx');
const fadeImg = read('web/src/islands/fadeImg.ts');
const playerApp = read('web/src/player/App.tsx');
const playerHome = read('web/src/player/components/Home.tsx');
const astroConfig = read('web/astro.config.mjs');
const serverJs = read('server.js');

const { isPrefetchRequest } = require('../../src/services/daily-stats');

describe('arm134 item 1: instant feedback', () => {
    test('the review vote paints optimistically and rolls back on refusal', () => {
        expect(reviewJs).toContain('paintCount(Math.max(0, oldCount + value))');
        expect(reviewJs).toContain('function rollback()');
        expect(reviewJs).toContain("Toast.success('Vote counted.')");
        expect(reviewJs).toContain("Toast.error('That vote did not go through. Please try again.')");
        // The server's own count replaces the optimistic one.
        expect(reviewJs).toContain('c.votes = res.votes');
        expect(reviewJs).toContain('paintCount(res.votes)');
    });

    test('the 401 path still belongs to the arm114 gate', () => {
        expect(reviewJs).toContain('if (r.status === 401) { authFailed = true; authed = false; return null; }');
        expect(reviewJs).toContain('You are browsing the queue signed out.');
    });

    test('the contribute submit confirms with a check and keeps the form on refusal', () => {
        expect(contributeJs).toContain("btn.classList.add('is-confirmed')");
        expect(contributeJs).toContain('/icons.svg#i-check');
        // The start field is cleared exactly once in the
        // whole script, inside the success branch: a refused
        // submission leaves everything typed untouched.
        const clears = contributeJs.split("document.getElementById('skipStart').value = ''").length - 1;
        expect(clears).toBe(1);
        expect(contributeJs.indexOf("document.getElementById('skipStart').value = ''"))
            .toBeGreaterThan(contributeJs.indexOf('if (res.ok)'));
    });

    test('the confirmed fill is one shared style for both buttons', () => {
        expect(css).toContain('.btn.is-confirmed { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); font-weight: 700; }');
    });
});

describe('arm134 item 2: blur-up posters', () => {
    test('the fade contract exists on both sides of the house', () => {
        expect(css).toContain('.ih-fade-img { opacity: 0; transition: opacity 0.25s ease; }');
        expect(css).toContain('.ih-fade-img.is-cached { transition: none; }');
        expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.ih-fade-img \{ transition: none; \}/);
        expect(fadeImg).toContain("node.classList.add('is-in', 'is-cached')");
        expect(siteJs).toContain('window.ihFadeImg = function (img)');
        expect(siteJs).toContain("img.classList.add('is-in', 'is-cached')");
    });

    test('all four surfaces use it: catalog, rails, play grid, show page', () => {
        expect(catalogApp).toContain('class="ih-fade-img"');
        expect(indexAstro).toContain("img.classList.add('ih-fade-img')");
        expect(playerHome).toContain('className="ih-fade-img"');
        expect(showApp).toContain('class="ih-fade-img"');
        expect(playerCss).toContain('.ihp .posterTile img.ih-fade-img');
    });
});

describe('arm134 item 3: timeline popovers', () => {
    test('segments are focusable, labelled with the full facts, and Escape closes', () => {
        expect(coverageGrid).toContain('tabIndex={0}');
        expect(coverageGrid).toContain('long, ${segStatusText(r).toLowerCase()}');
        expect(coverageGrid).toContain("if (e.key === 'Escape') closeAll();");
        // Escape also closes a hover-opened card, where focus
        // sits on the page rather than on the segment.
        expect(coverageGrid).toContain("document.addEventListener('keydown', onKey)");
        expect(coverageGrid).toContain('class="tl-pop"');
        expect(coverageGrid).toContain('role="tooltip"');
    });

    test('hover and pin are separate states, so a tap cannot open and close in one gesture', () => {
        expect(coverageGrid).toContain('const [hoverSeg, setHoverSeg] = useState<number | null>(null);');
        expect(coverageGrid).toContain('const [pinSeg, setPinSeg] = useState<number | null>(null);');
        expect(coverageGrid).toContain('const openSeg = pinSeg !== null ? pinSeg : hoverSeg;');
    });

    test('the popover is clamped inside the panel and floats outside the clipped timeline', () => {
        expect(coverageGrid).toContain('clamp(84px,');
        expect(css).toContain('.tl-wrap { position: relative; }');
        expect(css).toContain('.tl-pop {');
        expect(css).toContain('animation: tl-pop-in 0.18s ease both;');
    });
});

describe('arm134 item 4: rolling counter (superseded by arm141)', () => {
    // arm141 removed the count-up roll on the owner's consensus
    // fixes: the figures render at their true values immediately,
    // and the aria-hidden plus sr-only duplication the roll
    // needed is gone with it. The arm136 live polling survives
    // as direct value swaps. The full arm141 pins live in
    // arm141-consensus-fixes.test.js.
    test('the resting values are the true values', () => {
        expect(liveStats).toContain("{ value: fmt(stats.segments), label: 'Skip times' }");
        expect(liveStats).toContain("{ value: `${API_TOTAL}M`, label: 'API requests served' }");
    });

    test('the roll and its screen-reader duplication are gone', () => {
        expect(liveStats).not.toContain('ROLL_MS');
        expect(liveStats).not.toContain('rolledRef');
        expect(liveStats).not.toContain('aria-hidden="true"');
        expect(liveStats).not.toContain('sr-only');
        expect(liveStats).toContain('<span class="stat-num">{cell.value}</span>');
    });
});

describe('arm134 item 5: player key hints', () => {
    test('S skips through the engine and M opens Live Mark', () => {
        expect(playerApp).toContain('function skipByKey()');
        expect(playerApp).toContain('engineRef.current.confirmSkip(');
        expect(playerApp).toContain('latest.current.openMark()');
        expect(playerApp).toContain('latest.current.skipByKey()');
    });

    test('the handler stands down for typing, modifiers, and Live Mark', () => {
        expect(playerApp).toContain('target.closest(\'input, textarea, select, [contenteditable="true"]\')');
        expect(playerApp).toContain('if (latest.current.markingOpen) return;');
        expect(playerApp).toContain("if (latest.current.view.kind !== 'watch') return;");
    });

    test('the chip is first-time only and desktop only', () => {
        expect(playerApp).toContain('S</kbd> Skip');
        expect(playerApp).toContain('M</kbd> Mark');
        expect(playerApp).toContain("localStorage.getItem('ih-key-hint-v1')");
        expect(playerApp).toContain("window.matchMedia('(min-width: 900px) and (pointer: fine)').matches");
        expect(playerCss).toContain('.ihp .keyHint {');
        expect(playerCss).toContain('animation: key-hint-in 0.25s ease both;');
    });
});

describe('arm134 item 6: poster morph', () => {
    test('cross-page transitions are opted in with the root pair silenced', () => {
        expect(css).toContain('@view-transition { navigation: auto; }');
        expect(css).toContain('::view-transition-old(root), ::view-transition-new(root) { animation: none; }');
        expect(css).toContain('::view-transition-group(ih-poster) { animation-duration: 0.28s; }');
        expect(css).toContain('.ih-vt-armed .show-poster img, .ih-vt-armed .show-poster-skl { view-transition-name: ih-poster; }');
    });

    test('no client router anywhere in the pass', () => {
        const all = [css, siteJs, paletteJs, indexAstro, showAstro, catalogApp, showApp, astroConfig].join('\n');
        expect(all).not.toContain('ClientRouter');
        expect(all).not.toContain('astro:transitions');
    });

    test('only the clicked poster is named, on all three source surfaces', () => {
        expect(siteJs).toContain("img.style.viewTransitionName = 'ih-poster'");
        expect(siteJs).toContain("sessionStorage.setItem('ih-vt-poster', String(showId))");
        expect(catalogApp).toContain('onClick={(e) => armMorph(e, row[4])}');
        expect(indexAstro).toContain('window.ihArmPosterMorph(img, imdbId)');
        expect(paletteJs).toContain('window.ihArmPosterMorph(it.el ? it.el.querySelector');
    });

    test('the show page arms only when the note matches its own show', () => {
        expect(showAstro).toContain("sessionStorage.getItem('ih-vt-poster')");
        expect(showAstro).toContain("document.documentElement.classList.add('ih-vt-armed')");
        expect(showAstro).toContain('if (id && id === note)');
    });
});

describe('arm134 item 7: prefetch', () => {
    test('Astro prefetch is on, hover strategy, for all ordinary links', () => {
        expect(astroConfig).toContain('prefetch: {');
        expect(astroConfig).toContain('prefetchAll: true');
        expect(astroConfig).toContain("defaultStrategy: 'hover'");
    });

    test('session routes, downloads, and the API record link opt out', () => {
        expect(headerJs).toContain('<a href="/login" data-astro-prefetch="false">Sign in</a>');
        expect(headerJs).toContain('<a href="/logout" data-astro-prefetch="false">Sign out</a>');
        expect(indexAstro).toContain('href="/downloads/introhater_emby_1.0.5.0.zip" data-astro-prefetch="false"');
        expect(indexAstro).toContain('href="/downloads/mpv/1.0.1/introhater.lua" data-astro-prefetch="false"');
        expect(showApp).toContain('data-astro-prefetch="false">View in the API</a>');
        expect(read('web/src/legacy/profile.html')).toContain('<a href="/logout" data-astro-prefetch="false"');
        expect(read('web/src/legacy/contribute.html')).toContain('<a href="/login" data-astro-prefetch="false"');
        expect(read('web/src/legacy/api-keys.html')).toContain('<a href="/login" data-astro-prefetch="false"');
    });

    test('the server does not count a prefetch as a visit', () => {
        expect(serverJs).toContain('dailyStatsService.isPrefetchRequest(req, path)');
        expect(serverJs).toContain('if (!prefetch) {');
    });

    test('isPrefetchRequest reads the three browser markings and nothing else', () => {
        const req = (headers) => ({ headers });
        expect(isPrefetchRequest(req({ 'sec-purpose': 'prefetch' }), '/catalog.html')).toBe(true);
        expect(isPrefetchRequest(req({ purpose: 'prefetch' }), '/catalog.html')).toBe(true);
        expect(isPrefetchRequest(req({ 'x-moz': 'prefetch' }), '/catalog.html')).toBe(true);
        expect(isPrefetchRequest(req({ 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' }), '/catalog.html')).toBe(true);
        // A real navigation: dest document, user activated.
        expect(isPrefetchRequest(req({ 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', 'sec-fetch-user': '?1' }), '/catalog.html')).toBe(false);
        // The fetch-fallback header shape is also the shape of
        // the site's own API calls; on an API path it must
        // never read as a prefetch, or real API traffic would
        // stop counting.
        expect(isPrefetchRequest(req({ 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' }), '/api/stats')).toBe(false);
        expect(isPrefetchRequest(req({ 'sec-purpose': 'prefetch' }), '/api/v1/search')).toBe(false);
        expect(isPrefetchRequest(req({}), '/catalog.html')).toBe(false);
        expect(isPrefetchRequest(req({ 'user-agent': 'curl/8.0' }), '/catalog.html')).toBe(false);
        expect(isPrefetchRequest(null, '/catalog.html')).toBe(false);
        expect(isPrefetchRequest({}, '/catalog.html')).toBe(false);
    });
});
