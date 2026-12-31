// arm122 (audit round 4, M1 and P2): provider ID search reaches
// universe-only shows, and every search surface shares one title
// ranking.
//
// M1: the arm116 provider ID resolution only reached shows the
// catalog carries. A TMDB or TVDB ID whose show exists only in
// the show universe (no timings yet) returned nothing from
// searchCatalogTitles (behind /api/v1/search), from /api/search,
// and from the catalog listing behind the catalog UI, even though
// /show/tmdb:50000 is a live page. The catalog service now falls
// back to the universe identity when the catalog has no match.
//
// P2: /api/search ranked the Frieren mini-anime ahead of the main
// series while the catalog put the series first. rankByTitleQuery
// is the one ranking both surfaces apply.

jest.mock('axios');
jest.mock('../../src/utils/data-provider', () => ({
    fetchMetadataFromProvider: jest.fn().mockResolvedValue(null)
}));
jest.mock('../../src/repositories/catalog.repository', () => ({
    ensureInit: jest.fn().mockResolvedValue(),
    findByImdbId: jest.fn().mockResolvedValue(null),
    searchTitles: jest.fn().mockResolvedValue([]),
    findByTitle: jest.fn().mockResolvedValue(null),
    upsertCatalogEntry: jest.fn().mockResolvedValue({}),
    getCatalogData: jest.fn()
}));
jest.mock('../../src/services/external-id-map', () => ({
    resolveReadId: jest.fn().mockResolvedValue('')
}));
jest.mock('../../src/services/show-universe', () => ({
    getByImdb: jest.fn().mockReturnValue(null),
    getByTmdb: jest.fn().mockReturnValue(null),
    getByTvdb: jest.fn().mockReturnValue(null),
    ensureFresh: jest.fn().mockResolvedValue(false)
}));

const catalogRepository = require('../../src/repositories/catalog.repository');
const externalIdMap = require('../../src/services/external-id-map');
const showUniverse = require('../../src/services/show-universe');
const catalogService = require('../../src/services/catalog');

const HANYA_KAMU = { imdbId: null, tmdbId: 50000, tvdbId: null, title: 'Hanya Kamu', year: 2024 };
const FRIEREN = { imdbId: 'tt22248376', tmdbId: 209867, tvdbId: 424536, title: "Frieren: Beyond Journey's End", year: 2023 };
const FRIEREN_DOC = { imdbId: 'tt22248376', title: "Frieren: Beyond Journey's End", year: '2023', episodes: { '1:1': { season: 1, episode: 1, count: 2 } } };

beforeEach(() => {
    jest.clearAllMocks();
    externalIdMap.resolveReadId.mockResolvedValue('');
    catalogRepository.findByImdbId.mockResolvedValue(null);
    catalogRepository.searchTitles.mockResolvedValue([]);
    // clearAllMocks keeps implementations, so pin the universe
    // lookups back to their miss defaults after any test that
    // taught them a record.
    showUniverse.getByImdb.mockReturnValue(null);
    showUniverse.getByTmdb.mockReturnValue(null);
    showUniverse.getByTvdb.mockReturnValue(null);
});

describe('rankByTitleQuery (P2)', () => {
    const series = { title: "Frieren: Beyond Journey's End" };
    const mini = { title: "Frieren: Beyond Journey's End Original Mini-Anime - Magic of ??" };

    test('the main series ranks ahead of its mini-anime, whichever order they arrive in', () => {
        expect(catalogService.rankByTitleQuery([mini, series], 'Frieren', (d) => d.title)).toEqual([series, mini]);
        expect(catalogService.rankByTitleQuery([series, mini], 'Frieren', (d) => d.title)).toEqual([series, mini]);
    });

    test('prefix matches rank ahead of titles that merely contain the query', () => {
        const contains = { title: 'The Frieren Years' };
        expect(catalogService.rankByTitleQuery([contains, series], 'frieren', (d) => d.title)).toEqual([series, contains]);
    });

    test('an empty query keeps the input order', () => {
        expect(catalogService.rankByTitleQuery([mini, series], ' ', (d) => d.title)).toEqual([mini, series]);
    });
});

describe('searchCatalogTitles universe fallback (M1)', () => {
    test('tmdb:50000 returns Hanya Kamu from the universe when the catalog has no match', async () => {
        showUniverse.getByTmdb.mockReturnValue(HANYA_KAMU);
        const out = await catalogService.searchCatalogTitles('tmdb:50000');
        expect(out).toHaveLength(1);
        expect(out[0]).toMatchObject({
            imdbId: null,
            title: 'Hanya Kamu',
            year: 2024,
            type: 'series',
            episodes: {},
            totalSegments: 0,
            canonicalId: 'tmdb:50000',
            universeOnly: true
        });
        expect(showUniverse.getByTmdb).toHaveBeenCalledWith(50000);
    });

    test('a bare 50000 resolves through the TVDB universe index when TMDB misses', async () => {
        showUniverse.getByTvdb.mockReturnValue({ imdbId: null, tmdbId: null, tvdbId: 50000, title: 'Some Show', year: 2020 });
        const out = await catalogService.searchCatalogTitles('50000');
        expect(out).toHaveLength(1);
        expect(out[0].canonicalId).toBe('tvdb:50000');
        expect(showUniverse.getByTmdb).toHaveBeenCalledWith(50000);
        expect(showUniverse.getByTvdb).toHaveBeenCalledWith(50000);
    });

    test('a carried show still resolves through the catalog exactly as before, universe untouched', async () => {
        externalIdMap.resolveReadId.mockImplementation(async (id) => (id === 'tvdb:424536' ? 'tt22248376' : ''));
        catalogRepository.findByImdbId.mockResolvedValue(FRIEREN_DOC);
        const out = await catalogService.searchCatalogTitles('tvdb:424536');
        expect(out).toEqual([FRIEREN_DOC]);
        expect(showUniverse.getByTvdb).not.toHaveBeenCalled();
        expect(showUniverse.getByImdb).not.toHaveBeenCalled();
    });

    test('a map hit with no catalog doc falls back to the universe record for that IMDb ID', async () => {
        externalIdMap.resolveReadId.mockImplementation(async (id) => (id === 'tmdb:209867' ? 'tt22248376' : ''));
        showUniverse.getByImdb.mockReturnValue(FRIEREN);
        const out = await catalogService.searchCatalogTitles('tmdb:209867');
        expect(out).toHaveLength(1);
        expect(out[0]).toMatchObject({ imdbId: 'tt22248376', title: "Frieren: Beyond Journey's End", canonicalId: 'tt22248376' });
        expect(showUniverse.getByImdb).toHaveBeenCalledWith('tt22248376');
    });

    test('a bare number with a catalog title match returns the title match and no universe row', async () => {
        const doc = { imdbId: 'tt1234567', title: 'The 50000 Show' };
        catalogRepository.searchTitles.mockResolvedValue([doc]);
        showUniverse.getByTmdb.mockReturnValue(HANYA_KAMU);
        const out = await catalogService.searchCatalogTitles('50000');
        expect(out).toEqual([doc]);
        expect(showUniverse.getByTmdb).not.toHaveBeenCalled();
    });

    test('an unknown provider ID still returns nothing', async () => {
        const out = await catalogService.searchCatalogTitles('tmdb:50000');
        expect(out).toEqual([]);
        expect(showUniverse.ensureFresh).toHaveBeenCalled();
    });

    test('title search ranks the Frieren pair series-first at the service level', async () => {
        catalogRepository.searchTitles.mockResolvedValue([
            { imdbId: 'tt34754926', title: "Frieren: Beyond Journey's End Original Mini-Anime - Magic of ??" },
            { imdbId: 'tt22248376', title: "Frieren: Beyond Journey's End" }
        ]);
        const out = await catalogService.searchCatalogTitles('Frieren');
        expect(out.map((d) => d.imdbId)).toEqual(['tt22248376', 'tt34754926']);
    });
});

describe('resolveUniverseShowByProviderQuery (M1)', () => {
    test('a non-ID query is not an ID lookup at all', async () => {
        await expect(catalogService.resolveUniverseShowByProviderQuery('Frieren')).resolves.toBeNull();
        expect(externalIdMap.resolveReadId).not.toHaveBeenCalled();
        expect(showUniverse.getByTmdb).not.toHaveBeenCalled();
    });

    test('a show carried under the universe record own IMDb ID is left to the catalog path', async () => {
        showUniverse.getByTmdb.mockReturnValue({ imdbId: 'tt9999999', tmdbId: 50000, tvdbId: null, title: 'Carried Show', year: 2021 });
        catalogRepository.findByImdbId.mockImplementation(async (id) => (id === 'tt9999999' ? { imdbId: id } : null));
        await expect(catalogService.resolveUniverseShowByProviderQuery('tmdb:50000')).resolves.toBeNull();
    });

    test('a show carried under the map IMDb ID is left to the catalog path', async () => {
        externalIdMap.resolveReadId.mockImplementation(async (id) => (id === 'tmdb:50000' ? 'tt8888888' : ''));
        catalogRepository.findByImdbId.mockImplementation(async (id) => (id === 'tt8888888' ? { imdbId: id } : null));
        showUniverse.getByTmdb.mockReturnValue(HANYA_KAMU);
        await expect(catalogService.resolveUniverseShowByProviderQuery('tmdb:50000')).resolves.toBeNull();
    });
});

describe('getCatalogData universe fallback (M1, catalog UI surface)', () => {
    test('an ID search with no catalog match surfaces the universe show as one zero-coverage row', async () => {
        catalogRepository.getCatalogData.mockResolvedValue({ items: [], total: 9000, filteredTotal: 0 });
        showUniverse.getByTmdb.mockReturnValue(HANYA_KAMU);
        const out = await catalogService.getCatalogData(1, 25, 'tmdb:50000', { title: 1 });
        expect(out.filteredTotal).toBe(1);
        expect(out.total).toBe(9000);
        expect(Object.keys(out.media)).toEqual(['tmdb:50000']);
        expect(out.media['tmdb:50000']).toMatchObject({ title: 'Hanya Kamu', year: 2024, totalSegments: 0, episodes: {} });
    });

    test('an ID search the universe does not know stays empty', async () => {
        catalogRepository.getCatalogData.mockResolvedValue({ items: [], total: 9000, filteredTotal: 0 });
        const out = await catalogService.getCatalogData(1, 25, 'tmdb:50000', { title: 1 });
        expect(out.filteredTotal).toBe(0);
        expect(out.media).toEqual({});
    });

    test('a title search never touches the universe fallback', async () => {
        catalogRepository.getCatalogData.mockResolvedValue({ items: [], total: 9000, filteredTotal: 0 });
        const out = await catalogService.getCatalogData(1, 25, 'Frieren', { title: 1 });
        expect(out.filteredTotal).toBe(0);
        expect(showUniverse.getByTmdb).not.toHaveBeenCalled();
        expect(showUniverse.getByTvdb).not.toHaveBeenCalled();
    });
});
