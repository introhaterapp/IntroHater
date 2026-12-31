// API reference completeness (arm118): the reference page
// documented every public endpoint except the two a new client
// needs first, search and show identity. Pin both entries so
// the page cannot silently drift behind the API again.
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', '..', 'web', 'src', 'legacy', 'api.html'), 'utf8');

describe('API reference endpoint coverage', () => {
    test('documents the search endpoint', () => {
        expect(html).toContain('GET /api/v1/search?q={query}');
    });

    test('documents the show identity endpoint', () => {
        expect(html).toContain('GET /api/v1/universe/{id}');
    });
});
