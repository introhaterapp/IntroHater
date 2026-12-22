const express = require('express');
const request = require('supertest');
const axios = require('axios');

jest.mock('axios');

// --- Route-level mocks (same pattern as validate-config.test.js) ---
jest.mock('../../src/middleware/debridAuth', () => ({
    verifyDebridKey: jest.fn(),
    getProvider: jest.fn(() => ({ name: 'Real-Debrid' })),
    requireDebridAuth: (req, res, next) => next(),
    sessionOrDebridAuth: (req, res, next) => next()
}));
jest.mock('../../src/services/skip-service', () => ({}));
jest.mock('../../src/services/scraper-health', () => ({ getStatus: jest.fn(() => ({})) }));
jest.mock('../../src/config/swagger-config', () => ({}));
jest.mock('../../src/routes/stats', () => require('express').Router());
jest.mock('../../src/routes/moderation', () => require('express').Router());
jest.mock('../../src/routes/submissions', () => require('express').Router());

const mockCatalog = {
    getShowByTitle: jest.fn(),
    getShowByImdbId: jest.fn()
};
jest.mock('../../src/services/catalog', () => mockCatalog);

const mockProvider = {
    searchWithProvider: jest.fn(),
    fetchMetadataFromProvider: jest.fn()
};
jest.mock('../../src/utils/data-provider', () => mockProvider);

const dataProvider = require('../../src/utils/data-provider');
const apiRouter = require('../../src/routes/api');

const app = express();
app.use(express.json());
app.use('/api', apiRouter);

describe('searchWithProvider (real module, mocked axios)', () => {
    // The route tests above swap in a mock for this module; use the real
    // implementation via requireActual for provider behavior tests.
    const real = jest.requireActual('../../src/utils/data-provider');

    beforeEach(() => {
        jest.clearAllMocks();
        delete process.env.DATA_PROVIDER;
        delete process.env.OMDB_API_KEY;
        delete process.env.TMDB_API_KEY;
    });

    it('throws SEARCH_NOT_CONFIGURED instead of silently returning [] when no key is set', async () => {
        await expect(real.searchWithProvider('anything')).rejects.toMatchObject({
            code: 'SEARCH_NOT_CONFIGURED'
        });
    });

    it('paginates OMDB beyond page 1 and dedupes by imdbID', async () => {
        process.env.OMDB_API_KEY = 'k';
        const page = (items, total) => ({ data: { Search: items, totalResults: String(total), Response: 'True' } });
        axios.get
            .mockResolvedValueOnce(page([{ Title: 'A', imdbID: 'tt1' }, { Title: 'B', imdbID: 'tt2' }], 3))
            .mockResolvedValueOnce(page([{ Title: 'B', imdbID: 'tt2' }, { Title: 'C', imdbID: 'tt3' }], 3));

        const { Search } = await real.searchWithProvider('test');
        expect(Search.map(s => s.imdbID)).toEqual(['tt1', 'tt2', 'tt3']);
        expect(axios.get).toHaveBeenCalledTimes(2);
        expect(axios.get.mock.calls[1][1].params.page).toBe(2);
    });

    it('wraps provider HTTP failures as SEARCH_PROVIDER_ERROR', async () => {
        process.env.OMDB_API_KEY = 'k';
        axios.get.mockRejectedValueOnce(new Error('boom'));
        await expect(real.searchWithProvider('test')).rejects.toMatchObject({
            code: 'SEARCH_PROVIDER_ERROR'
        });
    });

    it('keeps TMDB hits whose IMDb ID cannot be resolved instead of dropping them', async () => {
        process.env.DATA_PROVIDER = 'TMDB';
        process.env.TMDB_API_KEY = 'k';
        axios.get
            .mockResolvedValueOnce({
                data: {
                    results: [
                        { id: 1, media_type: 'tv', name: 'Obscure Show', first_air_date: '2020-01-01', poster_path: null },
                        { id: 2, media_type: 'movie', title: 'Known Film', release_date: '2021-01-01', poster_path: null }
                    ]
                }
            })
            .mockResolvedValueOnce({ data: {} }) // external_ids for id 1: no imdb_id
            .mockResolvedValueOnce({ data: { imdb_id: 'tt999' } }); // id 2

        const { Search } = await real.searchWithProvider('show');
        expect(Search).toHaveLength(2);
        expect(Search[0].Title).toBe('Obscure Show');
        expect(Search[0].imdbID).toBeNull();
        expect(Search[1].imdbID).toBe('tt999');
    });
});

describe('GET /api/search (route)', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockCatalog.getShowByTitle.mockResolvedValue(null);
        mockCatalog.getShowByImdbId.mockResolvedValue(null);
        mockProvider.fetchMetadataFromProvider.mockResolvedValue(null);
    });

    it('returns empty Search for a missing query', async () => {
        const res = await request(app).get('/api/search');
        expect(res.statusCode).toBe(200);
        expect(res.body.Search).toEqual([]);
    });

    it('finds a title in the local catalog even when the provider fails (issue #23)', async () => {
        mockCatalog.getShowByTitle.mockResolvedValue({
            imdbId: 'tt0944947', title: 'Breaking Bad', year: '2008', type: 'series', poster: 'p.jpg'
        });
        mockProvider.searchWithProvider.mockRejectedValue(
            Object.assign(new Error('no key'), { code: 'SEARCH_NOT_CONFIGURED' })
        );

        const res = await request(app).get('/api/search?q=Breaking%20Bad');
        expect(res.statusCode).toBe(200);
        expect(res.body.Search).toHaveLength(1);
        expect(res.body.Search[0]).toMatchObject({ Title: 'Breaking Bad', imdbID: 'tt0944947', inCatalog: true });
        expect(res.body.providerError).toBe('SEARCH_NOT_CONFIGURED');
    });

    it('merges catalog + provider results and dedupes by imdbID', async () => {
        mockCatalog.getShowByTitle.mockResolvedValue({
            imdbId: 'tt1', title: 'Alpha', year: '2000', type: 'series', poster: null
        });
        mockProvider.searchWithProvider.mockResolvedValue({
            Search: [
                { Title: 'Alpha', Year: '2000', Type: 'series', Poster: 'x', imdbID: 'tt1' },
                { Title: 'Beta', Year: '2001', Type: 'movie', Poster: 'y', imdbID: 'tt2' }
            ]
        });

        const res = await request(app).get('/api/search?q=Alpha');
        expect(res.body.Search.map(s => s.imdbID)).toEqual(['tt1', 'tt2']);
        expect(res.body.providerError).toBeUndefined();
    });

    it('resolves a raw IMDb ID via catalog + provider metadata', async () => {
        mockCatalog.getShowByImdbId.mockResolvedValue({
            imdbId: 'tt0944947', title: 'Breaking Bad', year: '2008', type: 'series', poster: null
        });

        const res = await request(app).get('/api/search?q=tt0944947');
        expect(res.statusCode).toBe(200);
        expect(mockCatalog.getShowByImdbId).toHaveBeenCalledWith('tt0944947');
        expect(res.body.Search[0].imdbID).toBe('tt0944947');
    });

    it('surfaces provider failure with an empty catalog as providerError, not fake "no results"', async () => {
        mockProvider.searchWithProvider.mockRejectedValue(
            Object.assign(new Error('down'), { code: 'SEARCH_PROVIDER_ERROR' })
        );

        const res = await request(app).get('/api/search?q=Nothing');
        expect(res.statusCode).toBe(200);
        expect(res.body.Search).toEqual([]);
        expect(res.body.providerError).toBe('SEARCH_PROVIDER_ERROR');
    });

    it('serves a repeated search from cache without a second provider call (Loop 9)', async () => {
        mockProvider.searchWithProvider.mockResolvedValue({
            Search: [{ Title: 'Cachetown', Year: '2020', Type: 'series', Poster: 'z', imdbID: 'tt9001' }]
        });

        const first = await request(app).get('/api/search?q=Cachetown');
        const second = await request(app).get('/api/search?q=Cachetown');
        expect(first.statusCode).toBe(200);
        expect(second.statusCode).toBe(200);
        expect(second.body).toEqual(first.body);
        expect(mockProvider.searchWithProvider).toHaveBeenCalledTimes(1);
    });

    it('does not cache provider-error responses (Loop 9)', async () => {
        mockProvider.searchWithProvider.mockRejectedValue(
            Object.assign(new Error('down'), { code: 'SEARCH_PROVIDER_ERROR' })
        );

        const first = await request(app).get('/api/search?q=Errortown');
        const second = await request(app).get('/api/search?q=Errortown');
        expect(first.body.providerError).toBe('SEARCH_PROVIDER_ERROR');
        expect(second.body.providerError).toBe('SEARCH_PROVIDER_ERROR');
        expect(mockProvider.searchWithProvider).toHaveBeenCalledTimes(2);
    });
});
