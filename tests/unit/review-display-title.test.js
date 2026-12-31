// Review queue junk-title fallback (arm119) — the display-title
// block in web/public/js/pages/review.js, extracted and exercised
// directly. The fallback is display-only: a junk or missing title
// renders as "Untitled submission" and the stored submission is
// never touched. The pattern is deliberately narrow: one repeated
// token over and over, or nothing at all. A real title that merely
// contains numbers must never trip it.
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', '..', 'web', 'public', 'js', 'pages', 'review.js'), 'utf8');
const start = src.indexOf('// [display-title:start]');
const end = src.indexOf('// [display-title:end]');
const block = src.slice(start, end);
const { isJunkTitle, displayTitle } = new Function(block + '; return { isJunkTitle, displayTitle };')();

describe('review display title (arm119)', () => {
    test('the marked block is present and the renderer uses it', () => {
        expect(start).toBeGreaterThan(-1);
        expect(end).toBeGreaterThan(start);
        expect(src).toContain('var title = displayTitle(g);');
    });

    test('repeated-token and empty titles are junk', () => {
        for (const t of ['12 12 12', 'test test test', 'Test TEST test', 'abc abc', '7 7', '', '   ', null, undefined]) {
            expect(isJunkTitle(t)).toBe(true);
        }
    });

    test('real titles that contain numbers are not junk', () => {
        for (const t of ['Apollo 13', '24', 'The 100', '1917', '12 Monkeys', '9-1-1', 'Studio 60', 'Bleach', 'Se7en', 'The Office', 'Breaking Bad', 'Bleach: Thousand-Year Blood War']) {
            expect(isJunkTitle(t)).toBe(false);
        }
    });

    test('displayTitle falls back only for junk or missing titles', () => {
        expect(displayTitle({ title: '12 12 12' })).toBe('Untitled submission');
        expect(displayTitle({ title: 'Bleach' })).toBe('Bleach');
        expect(displayTitle({ title: 'Apollo 13' })).toBe('Apollo 13');
        expect(displayTitle({})).toBe('Untitled submission');
        expect(displayTitle({ title: '   ' })).toBe('Untitled submission');
        expect(displayTitle({ title: null })).toBe('Untitled submission');
    });
});
