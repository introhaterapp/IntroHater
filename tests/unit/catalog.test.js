

const axios = require('axios');


const mockCatalogRepository = {
    ensureInit: jest.fn().mockResolvedValue(),
    findByImdbId: jest.fn(),
    findShowMetaByImdbId: jest.fn(),
    searchTitles: jest.fn().mockResolvedValue([]),
    upsertCatalogEntry: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    getCatalogData: jest.fn(),
    getCatalogStats: jest.fn()
};

jest.mock('../../src/repositories/catalog.repository', () => mockCatalogRepository);
jest.mock('axios');
jest.mock('../../src/services/external-id-map', () => ({
    resolveReadId: jest.fn(async (id) => id)
}));

describe('Catalog Service', () => {
    let catalogService;

    beforeEach(() => {
        jest.clearAllMocks();
        delete process.env.DATA_PROVIDER;
        delete process.env.OMDB_API_KEY;
        delete process.env.TMDB_API_KEY;

        catalogService = require('../../src/services/catalog');
    });

    describe('fetchMetadata', () => {
        it('should fetch metadata from OMDB', async () => {
            process.env.DATA_PROVIDER = 'OMDB';
            process.env.OMDB_API_KEY = 'test-key';
            axios.get.mockResolvedValueOnce({
                data: {
                    Response: 'True',
                    Title: 'Breaking Bad',
                    Year: '2008',
                    Poster: 'https://example.com/poster.jpg'
                }
            });

            const result = await catalogService.fetchMetadata('tt0903747');

            expect(result).toEqual({
                Title: 'Breaking Bad',
                Year: '2008',
                Poster: 'https://example.com/poster.jpg'
            });
            expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('omdbapi.com'), expect.any(Object));
        });

        it('should fetch TV metadata from TMDB', async () => {
            process.env.DATA_PROVIDER = 'TMDB';
            process.env.TMDB_API_KEY = 'test-key';
            axios.get.mockResolvedValueOnce({
                data: {
                    movie_results: [],
                    tv_results: [{
                        name: 'Breaking Bad',
                        first_air_date: '2008-01-20',
                        poster_path: '/tv.jpg'
                    }]
                }
            });

            const result = await catalogService.fetchMetadata('tt0903747');

            expect(result).toEqual({
                Title: 'Breaking Bad',
                Year: '2008',
                Poster: 'https://image.tmdb.org/t/p/w500/tv.jpg'
            });
            expect(axios.get).toHaveBeenCalledWith(
                expect.stringContaining('api.themoviedb.org/3/find/tt0903747'),
                expect.objectContaining({
                    params: expect.objectContaining({ external_source: 'imdb_id' })
                })
            );
        });

        it('should return fallback data if all lookups fail', async () => {
            delete process.env.OMDB_API_KEY;
            axios.get.mockRejectedValue(new Error('Network error'));

            const result = await catalogService.fetchMetadata('tt0000000');

            expect(result.Title).toBe('tt0000000');
            expect(result.Year).toBe('????');
            expect(result.Poster).toBeNull();
        });
    });

    describe('registerShow', () => {
        it('should reject invalid IMDB IDs', async () => {
            await catalogService.registerShow('invalid-id:1:1');

            expect(mockCatalogRepository.upsertCatalogEntry).not.toHaveBeenCalled();
        });

        it('should register a new show with metadata', async () => {
            mockCatalogRepository.findByImdbId.mockResolvedValue(null);
            process.env.DATA_PROVIDER = 'OMDB';
            process.env.OMDB_API_KEY = 'test-key';
            axios.get.mockResolvedValueOnce({
                data: {
                    Response: 'True',
                    Title: 'Test Show',
                    Year: '2020',
                    Poster: null
                }
            });

            await catalogService.registerShow('tt1234567:1:1', 1);

            expect(mockCatalogRepository.upsertCatalogEntry).toHaveBeenCalledWith(
                'tt1234567',
                expect.objectContaining({
                    imdbId: 'tt1234567',
                    title: 'Test Show',
                    year: '2020'
                })
            );
        });
    });

    describe('getCatalogData', () => {
        it('should return paginated catalog data', async () => {
            mockCatalogRepository.getCatalogData.mockResolvedValue({
                items: [
                    { imdbId: 'tt111', title: 'Show A', year: '2020', totalSegments: 5 },
                    { imdbId: 'tt222', title: 'Show B', year: '2021', totalSegments: 3 }
                ],
                total: 50,
                filteredTotal: 50
            });

            const result = await catalogService.getCatalogData(1, 10, '', { title: 1 });

            expect(result.pagination.page).toBe(1);
            expect(result.pagination.limit).toBe(10);
            expect(Object.keys(result.media).length).toBe(2);
            expect(result.media['tt111'].title).toBe('Show A');
        });

        it('should handle empty catalog', async () => {
            mockCatalogRepository.getCatalogData.mockResolvedValue({
                items: [],
                total: 0,
                filteredTotal: 0
            });

            const result = await catalogService.getCatalogData();

            expect(Object.keys(result.media).length).toBe(0);
            expect(result.total).toBe(0);
        });
    });

    describe('getCatalogStats', () => {
        it('should return aggregated catalog stats', async () => {
            mockCatalogRepository.getCatalogStats.mockResolvedValue({
                showCount: 100,
                episodeCount: 5000
            });

            const result = await catalogService.getCatalogStats();

            expect(result.showCount).toBe(100);
            expect(result.episodeCount).toBe(5000);
        });
    });

    describe('bakeShowSegments', () => {
        it('should bake segments into existing catalog entry', async () => {
            mockCatalogRepository.findByImdbId.mockResolvedValue({
                imdbId: 'tt1234567',
                title: 'Test Show',
                episodes: {},
                totalSegments: 0
            });

            await catalogService.bakeShowSegments('tt1234567', {
                '1:1': [{ start: 10, end: 100 }],
                '1:2': [{ start: 15, end: 105 }]
            });

            expect(mockCatalogRepository.upsertCatalogEntry).toHaveBeenCalledWith(
                'tt1234567',
                expect.objectContaining({
                    totalSegments: 2
                })
            );
        });
    });

    describe('arm116 plausibility gate and totals', () => {
        const externalIdMap = require('../../src/services/external-id-map');

        it('registerShow registers a season 0 episode (specials are real)', async () => {
            mockCatalogRepository.findByImdbId.mockResolvedValue(null);
            process.env.DATA_PROVIDER = 'OMDB';
            process.env.OMDB_API_KEY = 'test-key';
            axios.get.mockResolvedValueOnce({
                data: { Response: 'True', Title: 'Test Show', Year: '2020', Poster: null }
            });

            await catalogService.registerShow('tt1234567:0:3', 2);

            const [, doc] = mockCatalogRepository.upsertCatalogEntry.mock.calls[0];
            expect(Object.keys(doc.episodes)).toEqual(['0:3']);
            expect(doc.episodes['0:3'].count).toBe(2);
            expect(doc.totalSegments).toBe(2);
            expect(doc.type).toBe('series');
        });

        it('registerShow never registers an implausible season', async () => {
            mockCatalogRepository.findByImdbId.mockResolvedValue(null);
            process.env.DATA_PROVIDER = 'OMDB';
            process.env.OMDB_API_KEY = 'test-key';
            axios.get.mockResolvedValueOnce({
                data: { Response: 'True', Title: 'Test Show', Year: '2020', Poster: null }
            });

            await catalogService.registerShow('tt1234567:46474:11', 1);

            const [, doc] = mockCatalogRepository.upsertCatalogEntry.mock.calls[0];
            expect(doc.episodes).toEqual({});
            expect(doc.totalSegments).toBe(0);
        });

        it('bakeShowSegments refuses implausible keys and purges stored ones', async () => {
            mockCatalogRepository.findByImdbId.mockResolvedValue({
                imdbId: 'tt1234567',
                title: 'Test Show',
                episodes: {
                    '1:1': { season: 1, episode: 1, count: 1, segments: [{ start: 1, end: 2 }] },
                    '46474:11': { season: 46474, episode: 11, count: 1, segments: [{ start: 1, end: 2 }] },
                    '1:NaN': { season: 1, episode: NaN, count: 1, segments: [] }
                },
                totalSegments: 3
            });

            await catalogService.bakeShowSegments('tt1234567', {
                '1:2': [{ start: 15, end: 105 }],
                '41923:1': [{ start: 1, end: 2 }]
            });

            const [, doc] = mockCatalogRepository.upsertCatalogEntry.mock.calls[0];
            expect(Object.keys(doc.episodes).sort()).toEqual(['1:1', '1:2']);
            // totalSegments is now the baked segment total, not
            // the episode-entry count: 1 (kept) + 1 (new) = 2.
            expect(doc.totalSegments).toBe(2);
        });

        it('searchCatalogTitles resolves a tmdb: prefixed query through the ID map', async () => {
            externalIdMap.resolveReadId.mockResolvedValue('tt22248376');
            const frieren = { imdbId: 'tt22248376', title: 'Frieren', episodes: {} };
            mockCatalogRepository.findByImdbId.mockResolvedValue(frieren);

            const results = await catalogService.searchCatalogTitles('tmdb:209867');

            expect(externalIdMap.resolveReadId).toHaveBeenCalledWith('tmdb:209867');
            expect(results).toEqual([frieren]);
            expect(mockCatalogRepository.searchTitles).not.toHaveBeenCalled();
        });

        it('searchCatalogTitles leads with the resolution for a bare numeric ID', async () => {
            externalIdMap.resolveReadId.mockImplementation(async (id) => (id === 'tmdb:209867' ? 'tt22248376' : id));
            const frieren = { imdbId: 'tt22248376', title: 'Frieren', episodes: {} };
            mockCatalogRepository.findByImdbId.mockResolvedValue(frieren);
            mockCatalogRepository.searchTitles.mockResolvedValue([]);

            const results = await catalogService.searchCatalogTitles('209867');

            expect(results).toEqual([frieren]);
        });

        it('searchCatalogTitles answers empty for an unresolvable prefixed ID', async () => {
            externalIdMap.resolveReadId.mockImplementation(async (id) => id);

            const results = await catalogService.searchCatalogTitles('tvdb:999999999');

            expect(results).toEqual([]);
            expect(mockCatalogRepository.searchTitles).not.toHaveBeenCalled();
        });
    });

    describe('getShowByImdbId', () => {
        it('should return show data by IMDB ID', async () => {
            const mockShow = {
                imdbId: 'tt1234567',
                title: 'Test Show',
                year: '2020',
                episodes: { '1:1': { segments: [{ start: 10, end: 100 }] } }
            };
            mockCatalogRepository.findByImdbId.mockResolvedValue(mockShow);

            const result = await catalogService.getShowByImdbId('tt1234567');

            expect(result).toEqual(mockShow);
        });

        it('should return null for non-existent show', async () => {
            mockCatalogRepository.findByImdbId.mockResolvedValue(null);

            const result = await catalogService.getShowByImdbId('tt0000000');

            expect(result).toBeNull();
        });
    });
});
