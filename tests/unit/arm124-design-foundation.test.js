// Design audit foundation (arm124): one brand mark, one amber
// and one paper, clean display numerals, the snapped token
// layer, and the PWA manifest. The audit (sections 1.1 to 1.4,
// roadmap item 1, and 4.6) found two brand marks in the wild
// (the amber IH tile in the header, a discontinued slate and
// purple mark on shares and the sign-in page), two rival amber
// and paper hexes, display numerals whose mono face put a gap
// after every comma, design tokens that page CSS had drifted
// away from, and a manifest that still pointed at the old mark.
// These tests pin the shipped-source side; the rendered side is
// proven in the after-arm124 renders.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const css = read('web/src/styles/global.css');
const header = read('web/src/components/SiteHeader.astro');
const footer = read('web/src/components/SiteFooter.astro');
const layout = read('web/src/layouts/BaseLayout.astro');
const icon = read('web/public/icon.svg');
const manifest = JSON.parse(read('web/public/manifest.json'));

function ruleFor(selector) {
    const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = css.match(new RegExp(esc + '\\s*\\{[^}]*\\}'));
    return m ? m[0] : null;
}

describe('arm124: one brand mark (audit 1.1)', () => {
    test('the master mark is a clean vector in the amber system', () => {
        expect(icon).toMatch(/<rect[^>]*fill="#e3a93c"/);
        expect(icon).toMatch(/stroke="#121110"/);
        // The discontinued slate and purple fills survive nowhere in it.
        expect(icon).not.toMatch(/2f4a67/i);
        expect(icon).not.toMatch(/9877e7|8767ec|8471c2/i);
        // Crisp geometry: a handful of shapes, not a traced raster.
        expect((icon.match(/<path/g) || []).length).toBe(0);
        expect(icon.length).toBeLessThan(2000);
    });

    test('header and footer render the asset, not a text tile', () => {
        for (const comp of [header, footer]) {
            expect(comp).toMatch(/<img class="brand-mark-img" src="\/icon\.svg"/);
            expect(comp).not.toMatch(/brand-mark"/);
        }
        expect(css).toMatch(/\.brand-mark-img\s*\{[^}]*width:\s*28px/);
    });

    test('the layout links the favicon set and the manifest', () => {
        expect(layout).toMatch(/rel="icon" href="\/icon\.svg"/);
        expect(layout).toMatch(/rel="apple-touch-icon" href="\/apple-touch-icon\.png"/);
        expect(layout).toMatch(/rel="manifest" href="\/manifest\.json"/);
    });
});

describe('arm124: one amber, one paper (audit 1.2)', () => {
    test('the token layer holds the single source values', () => {
        expect(css).toMatch(/--accent:\s*#e3a93c/);
        expect(css).toMatch(/--bg:\s*#f7f4ee/);
    });

    test('the rival hexes appear nowhere in the shipped web source', () => {
        const files = [
            'web/src/styles/global.css',
            'web/src/layouts/BaseLayout.astro',
            'web/src/components/SiteHeader.astro',
            'web/src/components/SiteFooter.astro',
            'web/public/manifest.json',
            'web/public/icon.svg'
        ];
        for (const f of files) {
            expect(read(f)).not.toMatch(/f2b33d|f7f2e9/i);
        }
        expect(manifest.background_color).toBe('#f7f4ee');
        expect(manifest.theme_color).toBe('#f7f4ee');
    });
});

describe('arm124: display numerals (audit 1.4)', () => {
    test('stat figures are set in the sans with zero letter-spacing', () => {
        for (const sel of ['.stat-num', '.stat-card .value']) {
            const rule = ruleFor(sel);
            expect(rule).not.toBeNull();
            expect(rule).toMatch(/font-family:\s*var\(--font\)/);
            expect(rule).toMatch(/letter-spacing:\s*0/);
            expect(rule).not.toMatch(/var\(--mono\)/);
        }
    });
});

describe('arm124: token snap (audit 1.3)', () => {
    test('the snapped type scale is declared', () => {
        for (const [name, px] of [['--fs-12', 12], ['--fs-13', 13], ['--fs-14', 14], ['--fs-16', 16], ['--fs-18', 18], ['--fs-22', 22], ['--fs-28', 28], ['--fs-36', 36], ['--fs-48', 48]]) {
            expect(css).toMatch(new RegExp(name + ':\\s*' + px + 'px'));
        }
    });

    test('three radii and two button heights are declared', () => {
        expect(css).toMatch(/--radius:\s*12px/);
        expect(css).toMatch(/--radius-sm:\s*8px/);
        expect(css).toMatch(/--radius-pill:\s*999px/);
        expect(css).toMatch(/--btn-h:\s*44px/);
        expect(css).toMatch(/--btn-h-lg:\s*48px/);
    });

    test('shared components consume the tokens', () => {
        expect(ruleFor('.btn')).toMatch(/min-height:\s*var\(--btn-h\)/);
        expect(ruleFor('.btn')).toMatch(/border-radius:\s*var\(--radius\)/);
        expect(ruleFor('.header-cta')).toMatch(/min-height:\s*var\(--btn-h\)/);
        expect(ruleFor('.header-cta')).toMatch(/border-radius:\s*var\(--radius-pill\)/);
        expect(ruleFor('.hero-actions .btn')).toMatch(/min-height:\s*var\(--btn-h-lg\)/);
        expect(css).not.toMatch(/border-radius:\s*999px/);
        expect(css).not.toMatch(/border-radius:\s*99px/);
    });
});

describe('arm124: PWA manifest (audit 4.6)', () => {
    test('the manifest opens the player and carries the unified mark', () => {
        expect(manifest.start_url).toBe('/play.html');
        expect(manifest.display).toBe('standalone');
        const srcs = manifest.icons.map((i) => i.src);
        expect(srcs).toContain('/icon-192.png');
        expect(srcs).toContain('/icon-512.png');
        expect(manifest.icons.some((i) => i.purpose === 'maskable' && i.src === '/icon-maskable-512.png')).toBe(true);
        for (const p of ['web/public/icon-192.png', 'web/public/icon-512.png', 'web/public/icon-maskable-512.png', 'web/public/apple-touch-icon.png', 'web/public/brand-lockup.svg']) {
            expect(fs.existsSync(path.join(root, p))).toBe(true);
        }
    });

    test('no service worker was added (the audit declines one)', () => {
        expect(fs.existsSync(path.join(root, 'web/public/sw.js'))).toBe(false);
        expect(layout).not.toMatch(/serviceWorker/);
    });
});
