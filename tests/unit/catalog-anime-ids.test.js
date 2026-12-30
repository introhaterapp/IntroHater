// Anime IDs on catalog show pages (arm106) — CatalogApp source
// pins. The catalog modal fetches the web-internal anime-ids
// endpoint when a show opens and renders an Anime IDs block only
// when entries come back, so unmapped and non-anime shows render
// exactly as before.
const fs = require('fs');
const path = require('path');

const tsx = fs.readFileSync(path.join(__dirname, '..', '..', 'web', 'src', 'islands', 'CatalogApp.tsx'), 'utf8');

describe('CatalogApp anime IDs block (arm106)', () => {
    test('fetches the anime-ids endpoint for the opened show', () => {
        expect(tsx).toContain('fetch(`/api/catalog/${row[4]}/anime-ids`)');
        expect(tsx).toContain('data.entries');
    });

    test('renders the block only when entries exist', () => {
        expect(tsx).toContain('animeIds.length > 0');
        expect(tsx).toContain('<strong>Anime IDs</strong>');
    });

    test('labels TV entries by season and links both namespaces', () => {
        expect(tsx).toContain("entry.type === 'TV' ? `Season ${entry.season}: ` : ''");
        expect(tsx).toContain('https://myanimelist.net/anime/${entry.malId}');
        expect(tsx).toContain('https://anilist.co/anime/${entry.anilistId}');
        expect(tsx).toContain('MyAnimeList');
        expect(tsx).toContain('AniList');
    });
});
