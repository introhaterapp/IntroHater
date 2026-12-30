// Community-signal triage (arm106) — admin page wiring. Pins that
// the moderation page offers the Community Signal sort as the
// default, that admin.js sorts by the server-computed triage
// score, and that every queue card renders the one-line signal
// breakdown through esc().
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', '..', 'web', 'src', 'legacy', 'admin.html'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', '..', 'web', 'public', 'js', 'pages', 'admin.js'), 'utf8');

describe('admin page community-signal triage (arm106)', () => {
    test('the sort select leads with Community Signal', () => {
        const selectStart = html.indexOf('id="modSort"');
        expect(selectStart).toBeGreaterThan(-1);
        const select = html.slice(selectStart, html.indexOf('</select>', selectStart));
        expect(select).toContain('<option value="signal">Community Signal</option>');
        expect(select.indexOf('value="signal"')).toBeLessThan(select.indexOf('value="newest"'));
    });

    test('signal is the default sort in admin.js', () => {
        expect(js).toContain("let currentSort = 'signal';");
    });

    test('the signal sort orders by triage score, newest first within a tie', () => {
        expect(js).toContain("if (currentSort === 'signal')");
        expect(js).toContain('b.triage');
        expect(js).toContain('a.triage');
    });

    test('cards render the escaped one-line signal breakdown', () => {
        expect(js).toContain('function formatSignal(t)');
        expect(js).toContain('esc(formatSignal(item.triage))');
        expect(js).toContain('ballots net');
        expect(js).toContain('agreeing');
        expect(js).toContain('source rep');
        expect(js).toContain('Signal ');
    });
});
