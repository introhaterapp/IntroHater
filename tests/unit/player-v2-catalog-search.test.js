// Player v2 catalog search + coverage (SPEC section 6 addition 1):
// searchCatalogTitles searches OUR catalog only, ranks prefix title
// matches ahead of substring matches, matches a bare IMDb ID exactly;
// getShowCoverage counts tracked vs covered episodes from the catalog
// keys plus the visible segment store.

jest.mock('axios');
jest.mock('../../src/utils/data-provider', () => ({
    fetchMetadataFromProvider: jest.fn().mockResolvedValue(null)
}));
jest.mock('../../src/repositories/catalog.repository', () => ({
    ensureInit: jest.fn().mockResolvedValue(),
    findByImdbId: jest.fn().mockResolvedValue(null),
    searchTitles: jest.fn().mockResolvedValue([]),
    findByTitle: jest.fn().mockResolvedValue(null),
    upsertCatalogEntry: jest.fn().mockResolvedValue({})
}));

const catalogRepository = require('../../src/repositories/catalog.repository');
const catalogService = require('../../src/services/catalog');

describe('catalog service: searchCatalogTitles', () => {
    beforeEach(() => { jest.clearAllMocks(); });

    test('empty query returns no results and touches nothing', async () => {
        await expect(catalogService.searchCatalogTitles('   ')).resolves.toEqual([]);
        await expect(catalogService.searchCatalogTitles('')).resolves.toEqual([]);
        expect(catalogRepository.searchTitles).not.toHaveBeenCalled();
        expect(catalogRepository.findByImdbId).not.toHaveBeenCalled();
    });

    test('a bare IMDb ID matches exactly, case-insensitively', async () => {
        const doc = { imdbId: 'tt0903747', title: 'Breaking Bad' };
        catalogRepository.findByImdbId.mockResolvedValue(doc);
        await expect(catalogService.searchCatalogTitles('TT0903747')).resolves.toEqual([doc]);
        expect(catalogRepository.findByImdbId).toHaveBeenCalledWith('tt0903747');
        expect(catalogRepository.searchTitles).not.toHaveBeenCalled();
    });

    test('an unknown IMDb ID returns no results', async () => {
        catalogRepository.findByImdbId.mockResolvedValue(null);
        await expect(catalogService.searchCatalogTitles('tt0000000')).resolves.toEqual([]);
    });

    test('title search ranks prefix matches ahead of substring matches', async () => {
        catalogRepository.searchTitles.mockResolvedValue([
            { imdbId: 'tt1', title: 'A Breaking Story' },
            { imdbId: 'tt2', title: 'Breaking Bad' },
            { imdbId: 'tt3', title: 'Breaking In' },
            { imdbId: 'tt4', title: 'Heartbreaking' }
        ]);
        const out = await catalogService.searchCatalogTitles('breaking');
        expect(out.map(d => d.imdbId)).toEqual(['tt2', 'tt3', 'tt1', 'tt4']);
    });

    test('the limit slices after ranking', async () => {
        catalogRepository.searchTitles.mockResolvedValue([
            { imdbId: 'tt1', title: 'The Alpha' },
            { imdbId: 'tt2', title: 'Alpha' },
            { imdbId: 'tt3', title: 'Alphabet City' }
        ]);
        const out = await catalogService.searchCatalogTitles('alpha', 2);
        expect(out.map(d => d.imdbId)).toEqual(['tt2', 'tt3']);
    });

    test('catalog only: the repository title search is the one source', async () => {
        catalogRepository.searchTitles.mockResolvedValue([]);
        await expect(catalogService.searchCatalogTitles('nothing')).resolves.toEqual([]);
        expect(catalogRepository.searchTitles).toHaveBeenCalledWith('nothing', 100);
    });
});


