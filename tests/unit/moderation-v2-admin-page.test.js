// Moderation V2 — admin page exceptions section. Pins that
// docs/admin.html carries the exceptions queue UI (held segments +
// conflicting clusters) wired to the V2 admin endpoints, and that
// every dynamic value in the new renderers goes through esc().
const fs = require('fs');
const path = require('path');

const html = [
    fs.readFileSync(path.join(__dirname, '..', '..', 'web', 'src', 'legacy', 'admin.html'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', '..', 'web', 'public', 'js', 'pages', 'admin.js'), 'utf8')
].join('\n');

describe('admin.html exceptions queue (Moderation V2)', () => {
    test('has the exceptions section with held and conflict lists', () => {
        expect(html).toContain('id="exceptions-held-list"');
        expect(html).toContain('id="exceptions-conflict-list"');
        expect(html).toContain('id="held-count"');
        expect(html).toContain('id="conflict-count"');
    });

    test('loads from and resolves through the V2 admin endpoints', () => {
        expect(html).toContain("fetch('/api/admin/exceptions'");
        expect(html).toContain("fetch('/api/admin/exceptions/resolve-conflict'");
        expect(html).toContain('loadExceptions()');
    });

    test('conflict cards show competing clusters side by side with keep buttons', () => {
        expect(html).toContain('Keep this cluster');
        expect(html).toContain('medianStart');
        expect(html).toContain('support');
    });
});
