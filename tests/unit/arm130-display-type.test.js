// Display typeface (arm130, design audit 1.5): the last piece
// of the design-law program. Until now --font-display aliased
// the body face, so every headline was Source Sans at a heavy
// weight. The owner picked Fraunces from the three candidates
// arm128 rendered on the real homepage, at weight 900. arm130
// self-hosts the face (the latin file is byte for byte the one
// the approved renders were made with) and points the display
// token at it: headlines only. Body text, UI text, and mono do
// not move, and the stat figures keep the sans with their
// tabular alignment (arm124, audit 1.4). These tests pin the
// shipped source; the rendered side is proven in the
// after-arm130 renders against the approved candidates.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const css = read('web/src/styles/global.css');
const fontsCss = read('web/public/fonts/fonts.css');

function ruleFor(selector) {
    const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = css.match(new RegExp(esc + '\\s*\\{[^}]*\\}'));
    return m ? m[0] : null;
}

describe('arm130: Fraunces is self-hosted (audit 1.5)', () => {
    test('the display token names the face and a serif fallback', () => {
        expect(css).toMatch(/--font-display:\s*"Fraunces", Georgia/);
        expect(css).not.toMatch(/--font-display:\s*var\(--font\)/);
    });

    test('fonts.css declares the face at 900 for the three subsets', () => {
        for (const sub of ['latin', 'latin-ext', 'vietnamese']) {
            expect(fontsCss).toContain(`/fonts/Fraunces-900-${sub}.woff2`);
            expect(fs.existsSync(path.join(root, 'web', 'public', 'fonts', `Fraunces-900-${sub}.woff2`))).toBe(true);
        }
        const faces = fontsCss.match(/@font-face \{\n  font-family: 'Fraunces';\n  font-style: normal;\n  font-weight: 900;/g) || [];
        expect(faces.length).toBe(3);
    });

    test('no font file is loaded from an external host', () => {
        expect(fontsCss).not.toMatch(/url\(https?:\/\//);
    });
});

describe('arm130: the display slots carry the face', () => {
    test('the homepage hero headline', () => {
        const rule = ruleFor('.home-hero h1');
        expect(rule).toMatch(/font-family:\s*var\(--font-display\)/);
        expect(rule).toMatch(/font-weight:\s*900/);
        expect(rule).toMatch(/letter-spacing:\s*-0\.01em/);
        // The size and line-height the headline already had stay.
        expect(rule).toMatch(/font-size:\s*clamp\(2\.75rem, 5\.6vw, 4\.4rem\)/);
        expect(rule).toMatch(/line-height:\s*1\.03/);
    });

    test('page heroes and show titles', () => {
        const rule = ruleFor('.page-hero-title, .hero-title');
        expect(rule).toMatch(/font-family:\s*var\(--font-display\)/);
        expect(rule).toMatch(/font-weight:\s*900/);
        expect(rule).toMatch(/letter-spacing:\s*-0\.01em/);
    });

    test('bare h1 headlines and the homepage section headlines', () => {
        const h1 = ruleFor('h1');
        expect(h1).toMatch(/font-family:\s*var\(--font-display\)/);
        expect(h1).toMatch(/font-weight:\s*900/);
        const section = ruleFor('.section-head-left h2');
        expect(section).toMatch(/font-family:\s*var\(--font-display\)/);
        expect(section).toMatch(/font-weight:\s*900/);
    });

    test('the compact app hero keeps its size step and tighter tracking', () => {
        const rule = ruleFor('.page-hero-app .page-hero-title');
        expect(rule).toMatch(/font-size:\s*var\(--fs-28\)/);
        expect(rule).toMatch(/letter-spacing:\s*-0\.02em/);
    });
});

describe('arm130: what does not move', () => {
    test('the stat figures stay in the sans, tabular, untracked', () => {
        for (const sel of ['.stat-num', '.stat-card .value']) {
            const rule = ruleFor(sel);
            expect(rule).toMatch(/font-family:\s*var\(--font\)/);
            expect(rule).toMatch(/letter-spacing:\s*0/);
            expect(rule).not.toMatch(/--font-display/);
        }
    });

    test('the body still sets the sans', () => {
        expect(css).toMatch(/--font-body:\s*var\(--font\)/);
        expect(css).toMatch(/--font:\s*"Source Sans 3"/);
    });
});
