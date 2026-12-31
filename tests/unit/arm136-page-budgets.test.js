// Page weight budgets (arm136, item 5): the build now weighs
// the main pages and fails when one grows past its budget, so
// the polish passes cannot quietly make the site heavy. The
// checker (scripts/check-page-budgets.js) measures a built
// page the way a browser first receives it: the document plus
// its referenced same-origin stylesheets, scripts, icons, and
// images at gzip size, plus the font files the fonts
// stylesheet names. External artwork (Metahub posters) and
// runtime loads (the player's codec libraries) are outside
// the document budget by design; see the checker's header.
//
// These tests pin the budgets file's shape, prove the checker
// catches a breach on a fixture tree, and, when a built dist
// is present (CI builds before the unit suite runs), enforce
// the real budgets against it.
const fs = require('fs');
const os = require('os');
const path = require('path');

const checker = require('../../scripts/check-page-budgets');

describe('arm136 page budgets file', () => {
    const budgets = checker.loadBudgets();

    test('covers the five main pages, each with per-type and total budgets', () => {
        expect(Object.keys(budgets.pages).sort()).toEqual(['catalog', 'changelog', 'home', 'play', 'show']);
        for (const [name, cfg] of Object.entries(budgets.pages)) {
            expect(typeof cfg.file).toBe('string');
            expect(cfg.file).toMatch(/\.html$/);
            for (const type of ['html', 'css', 'js', 'img', 'font', 'total']) {
                expect(typeof cfg.budget[type]).toBe('number');
                expect(cfg.budget[type]).toBeGreaterThan(0);
            }
            expect(name).toBeTruthy();
        }
    });
});

describe('arm136 budget checker on a fixture tree', () => {
    function fixtureDist() {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-budgets-'));
        fs.mkdirSync(path.join(dir, 'fonts'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'index.html'),
            '<link rel="stylesheet" href="/fonts/fonts.css">'
            + '<link rel="stylesheet" href="/app.css">'
            + '<script src="/app.js"></script>'
            + '<img src="/poster.png">'
            + '<img src="https://images.metahub.space/poster/medium/tt0903747/img">');
        fs.writeFileSync(path.join(dir, 'fonts', 'fonts.css'),
            '@font-face { src: url(/fonts/a.woff2); } @font-face { src: url(b.woff2); }');
        fs.writeFileSync(path.join(dir, 'fonts', 'a.woff2'), Buffer.alloc(4000, 7));
        fs.writeFileSync(path.join(dir, 'fonts', 'b.woff2'), Buffer.alloc(3000, 9));
        fs.writeFileSync(path.join(dir, 'app.css'), 'body { color: #1d1a16; }'.repeat(20));
        fs.writeFileSync(path.join(dir, 'app.js'), 'console.log("x");'.repeat(50));
        fs.writeFileSync(path.join(dir, 'poster.png'), Buffer.alloc(2000, 3));
        return dir;
    }

    test('measures html, css, js, img, and font; external posters are not counted', () => {
        const m = checker.measurePage(fixtureDist(), 'index.html');
        expect(m.html).toBeGreaterThan(0);
        expect(m.css).toBeGreaterThan(0);
        expect(m.js).toBeGreaterThan(0);
        expect(m.img).toBeGreaterThan(0);
        expect(m.font).toBeGreaterThan(0);
        // Only the one same-origin poster counts; the Metahub
        // image in the markup is not in the asset list.
        const refs = m.assets.map((a) => a.ref);
        expect(refs.some((r) => r.includes('metahub'))).toBe(false);
        expect(refs).toContain('/poster.png');
        expect(m.total).toBe(m.html + m.css + m.js + m.img + m.font + m.other);
    });

    test('a page over budget is named, with its type', () => {
        const budgets = {
            pages: {
                home: {
                    file: 'index.html',
                    budget: { html: 100000, css: 100000, js: 10, img: 100000, font: 100000, total: 1000000 },
                },
            },
        };
        const { violations } = checker.checkBudgets(fixtureDist(), budgets);
        expect(violations).toEqual([
            expect.objectContaining({ page: 'home', type: 'js', budget: 10 }),
        ]);
    });

    test('a page inside budget passes clean', () => {
        const budgets = {
            pages: {
                home: {
                    file: 'index.html',
                    budget: { html: 100000, css: 100000, js: 100000, img: 100000, font: 100000, total: 1000000 },
                },
            },
        };
        const { violations, missing } = checker.checkBudgets(fixtureDist(), budgets);
        expect(missing).toEqual([]);
        expect(violations).toEqual([]);
    });
});

describe('arm136 page budgets against the built site', () => {
    const budgets = checker.loadBudgets();
    const allBuilt = Object.values(budgets.pages)
        .every((cfg) => fs.existsSync(path.join(checker.DEFAULT_DIST, cfg.file)));

    (allBuilt ? test : test.skip)('every budgeted page is inside its budget in dist', () => {
        const { violations, missing } = checker.checkBudgets(checker.DEFAULT_DIST, budgets);
        expect(missing).toEqual([]);
        expect(violations).toEqual([]);
    });
});
