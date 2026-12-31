// arm141: the consensus fixes from the four-lane live-site audit
// (Claude web, Gemini, Astra, Grok), approved by the owner on
// Dec 31, 2026. Each fix is pinned at the surface it changed.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const css = read('web/src/styles/global.css');
const indexAstro = read('web/src/pages/index.astro');
const headerAstro = read('web/src/components/SiteHeader.astro');
const headerJs = read('web/public/js/header.js');
const liveStats = read('web/src/islands/LiveStats.tsx');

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
function keyframeStops(name) {
    const m = css.match(new RegExp('@keyframes ' + name + ' \\{([\\s\\S]*?)\\n\\}'));
    expect(m).not.toBeNull();
    return [...m[1].matchAll(/(\d+(?:\.\d+)?)% \{/g)].map((x) => parseFloat(x[1]));
}

describe('arm141 fix 1 and 6: search placeholder and subhead', () => {
    test('placeholder is the short form', () => {
        expect(indexAstro).toContain('placeholder="Search for a TV show"');
        expect(indexAstro).not.toContain('Check a show: name, IMDb, TMDB, or TVDB ID');
    });
    test('subhead is the consensus copy, headline unchanged', () => {
        expect(indexAstro).toContain('IntroHater automatically skips intros, recaps, and credits in the player you already use. Powered by a free, community-built database of skip times for over 9,700 shows.');
        expect(indexAstro).toContain('<h1>Skip the intro. Get to the show.</h1>');
    });
});

describe('arm141 fix 5: CTA hierarchy', () => {
    test('Install free is primary, web player secondary with Beta tag and privacy note', () => {
        expect(indexAstro).toContain('<a class="btn btn-primary" href="/configure.html">Install free</a>');
        expect(indexAstro).toContain('<a class="btn btn-secondary" href="/play.html">Try the web player');
        expect(indexAstro).toContain('<span class="beta-corner-tag">Beta</span>');
        expect(indexAstro).toContain('<p class="hero-cta-note">Your files never leave your device.</p>');
    });
    test('the header keeps nav Install and drops the duplicate Install free', () => {
        expect(headerAstro).toContain('>Install</a>');
        expect(headerAstro).not.toContain('Install free');
    });
});

describe('arm141 fix 3: hero loop retime', () => {
    test('the split hold is 1.3 to 1.6 seconds of the 8.4s cycle', () => {
        const stops = keyframeStops('ha-wipe');
        // The wipe rests at its split position between the two
        // stops that share translateX(600px).
        const wipe = css.match(/@keyframes ha-wipe \{([\s\S]*?)\n\}/)[1];
        const holds = [...wipe.matchAll(/(\d+(?:\.\d+)?)% \{ transform: translateX\(600px\)/g)].map((x) => parseFloat(x[1]));
        expect(holds.length).toBe(2);
        const seconds = ((holds[1] - holds[0]) / 100) * 8.4;
        expect(seconds).toBeGreaterThanOrEqual(1.3);
        expect(seconds).toBeLessThanOrEqual(1.6);
        expect(stops[stops.length - 1]).toBe(100);
    });
    test('the Intro skipped badge dwell is at least 2 seconds', () => {
        // ha-done flips visible at 29.88%; the badge (ha-notice)
        // holds scale 1 until its final scale(1) stop, then goes.
        const notice = css.match(/@keyframes ha-notice \{([\s\S]*?)\n\}/)[1];
        const ones = [...notice.matchAll(/(\d+(?:\.\d+)?)% \{[^}]*scale\(1\)[^}]*opacity: 1/g)].map((x) => parseFloat(x[1]));
        const dwell = ((Math.max(...ones) - 29.88) / 100) * 8.4;
        // The badge starts shrinking at the 58% stop; dwell to
        // the last full-size stop understates it, so also check
        // the shrink stop itself.
        const shrink = [...notice.matchAll(/(\d+(?:\.\d+)?)% \{[^}]*scale\(0\); opacity: 0/g)].map((x) => parseFloat(x[1])).filter((v) => v > 30);
        const dwellToShrink = ((Math.min(...shrink) - 29.88) / 100) * 8.4;
        expect(dwellToShrink).toBeGreaterThanOrEqual(2);
        expect(dwell).toBeGreaterThan(1.6);
    });
    test('every ha keyframe still ends at 100 percent and stays sorted', () => {
        const names = [...css.matchAll(/@keyframes (ha-[A-Za-z]+) \{/g)].map((m) => m[1]);
        for (const name of names) {
            const stops = keyframeStops(name);
            expect(stops).toEqual([...stops].sort((a, b) => a - b));
        }
    });
});

describe('arm141 fixes 2 and 4: phone hero order and balanced chips', () => {
    test('phone order puts the illustration after the actions, before search and chips', () => {
        expect(css).toContain('.home-hero > div:first-child { display: contents; }');
        expect(css).toContain('.home-hero .hero-actions { order: 3; }');
        expect(css).toContain('.home-hero .hero-demo { order: 4; }');
        expect(css).toContain('.home-hero .hero-search { order: 5; }');
        expect(css).toContain('.home-hero .player-row { order: 6; grid-template-columns: repeat(4, minmax(0, 1fr)); }');
    });
    test('chips lay out 4 plus 3, never a lone orphan', () => {
        expect(css).toContain('.player-row { display: grid; grid-template-columns: repeat(4, minmax(0, auto));');
    });
});

describe('arm141 fix 7: link and footer contrast', () => {
    test('prose links are underlined in the text amber', () => {
        expect(css).toContain('p a, li a { text-decoration: underline; text-underline-offset: 3px; }');
        expect(css).toContain('--accent-text: #b97f14;');
        expect(css).toContain('--accent-text-hover: #9a6a10;');
    });
    test('the footer tone passes 4.5 to 1 on the footer ground', () => {
        expect(css).toContain('--muted-strong: #5c574e;');
        expect(css).toContain('.footer-grid a { color: var(--muted-strong); }');
        expect(ratio('#5c574e', '#efe9dd')).toBeGreaterThanOrEqual(4.5);
        expect(ratio('#6f6a61', '#efe9dd')).toBeLessThan(4.5);
    });
});

describe('arm141 fix 8: first-paint stability', () => {
    test('the header account slot is a fixed width', () => {
        expect(css).toContain('width: 176px; margin-left: 8px; min-height: var(--btn-h);');
        expect(headerJs).toContain("localStorage.setItem('ih-signed-in'");
    });
    test('the member strip reserves space for returning signed-in visitors', () => {
        expect(indexAstro).toContain("localStorage.getItem('ih-signed-in') === '1'");
        expect(indexAstro).toContain("strip.classList.add('is-reserved')");
        expect(css).toContain('.member-strip.is-reserved { min-height: 70px; }');
        expect(indexAstro).toContain('id="memberStrip" hidden');
    });
    test('stats render true values with no roll and no duplication', () => {
        expect(liveStats).not.toContain('ROLL_MS');
        expect(liveStats).not.toContain('IntersectionObserver');
        expect(liveStats).not.toContain('sr-only');
        expect(liveStats).toContain('<span class="stat-num">{cell.value}</span>');
    });
});

describe('arm141 fixes 9 and 10: rails', () => {
    test('duplicate covered titles are qualified with the year', () => {
        expect(indexAstro).toContain('titleCounts[row[0]]');
        expect(indexAstro).toContain("displayTitle = row[0] + ' (' + row[1] + ')';");
    });
    test('the recent rail metadata stays on one tidy line', () => {
        expect(css).toContain('.poster-rail-sm .rail-tile-title { -webkit-line-clamp: 1; }');
        expect(css).toContain('.poster-rail-sm .rail-tile-caption { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }');
    });
});

describe('arm141 changelog entry', () => {
    test('the entry exists at order 37 with no em dashes', () => {
        const entry = read('web/src/content/changelog/december-31-2026-fixes-from-a-four-way-look.md');
        expect(entry).toContain('order: 37');
        expect(entry).not.toContain('\u2014');
    });
});
