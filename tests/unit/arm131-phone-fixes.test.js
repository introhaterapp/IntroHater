// The owner's phone-review fix pass (arm131): four fixes from
// his own screenshots of arm129/arm130, nothing else. The hero
// button row stops stretching the Install button, the stats
// strip stays one row at every width, the signed-in strip and
// the leaderboard pin can never print a NaN rank, and the
// catalog count caption (open since arm122) is strictly true
// in both of its cases. These tests pin the shipped source;
// the rendered side is proven in the after-arm131 renders,
// including session-stubbed ranked and unranked strips.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const css = read('web/src/styles/global.css');
const indexAstro = read('web/src/pages/index.astro');
const leaderboardJs = read('web/public/js/pages/leaderboard.js');
const catalogApp = read('web/src/islands/CatalogApp.tsx');
const statsRoute = read('src/routes/stats.js');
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

describe('arm131: the hero button row', () => {
    test('the row tops its children, so the Install button keeps the house height', () => {
        expect(css).toMatch(/\.hero-actions \{[^}]*align-items: flex-start/);
    });

    test('the beta corner tag and the privacy caption are untouched', () => {
        expect(indexAstro).toContain('beta-corner-tag');
        expect(indexAstro).toContain('<p class="hero-cta-note">Your files never leave your device.</p>');
        expect(css).toContain('.beta-corner-tag');
    });
});

describe('arm131: the stats strip stays one row', () => {
    test('the phone breakpoint no longer breaks the strip into two columns', () => {
        expect(css).not.toMatch(/\.stats-strip \{ grid-template-columns: repeat\(2, 1fr\) \}/);
        expect(css).toMatch(/\.stats-strip \{ display: grid; grid-template-columns: repeat\(5, 1fr\)/);
    });

    test('on a phone the figures and labels step down, labels at the 12px floor', () => {
        const phone = css.slice(css.indexOf('@media (max-width: 640px)'));
        expect(phone).toMatch(/\.stat-num \{ font-size: 1rem; \}/);
        expect(phone).toMatch(/\.stat-label \{ font-size: var\(--fs-12\)/);
    });
});

describe('arm131: a rank is a number or nothing', () => {
    test('the personal stats endpoint derives null for unranked, never a display string', () => {
        expect(statsRoute).toContain('rank: rank > 0 ? rank : null');
        expect(statsRoute).not.toMatch(/rank: "-"/);
        expect(statsRoute).not.toMatch(/rank > 0 \? rank : "-"/);
    });

    test('the homepage strip derives rank strictly and has an honest unranked line', () => {
        expect(indexAstro).toContain('var ranked = isFinite(rankNum) && rankNum > 0;');
        expect(indexAstro).toContain("'rank #' + rankNum.toLocaleString('en-US') + ' on the leaderboard'");
        expect(indexAstro).toContain('You are not on the leaderboard yet');
        expect(indexAstro).not.toContain('if (data.rank) facts.push');
    });

    test('the leaderboard pin derives rank strictly too', () => {
        expect(leaderboardJs).toContain('Number.isFinite(rankRaw) && rankRaw > 0 ? rankRaw : 0');
        expect(leaderboardJs).not.toContain('rank: data.rank || 0');
        expect(leaderboardJs).not.toContain('Number(mySession.rank) || 0');
    });
});

describe('arm131: the catalog count caption, both cases true', () => {
    test('the carried case keeps its count and its qualifier', () => {
        expect(catalogApp).toMatch(/shows with at least one indexed episode/);
    });

    test('the universe case gets its own sentence instead of a count it is not part of', () => {
        expect(catalogApp).toMatch(/with no indexed episodes yet/);
        expect(catalogApp).not.toContain("universeRow ? '' :");
    });
});

describe('arm131: the changelog entry', () => {
    test('the entry exists and carries the one New badge', () => {
        expect(changelog).toContain('Fixes from a closer look');
        expect((changelog.match(/changelog-new/g) || []).length).toBe(1);
    });
});
