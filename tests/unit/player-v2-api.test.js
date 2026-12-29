// Player v2 API additions (SPEC section 6): versioned catalog
// search, skipTimes on the episodes response, the season segments
// endpoint, and referenceDuration / durationObservations on segment
// responses. All four are additive; these tests pin the new shapes
// and that existing fields are untouched.

const express = require('express');
const request = require('supertest');

jest.mock('../../src/services/apiKey', () => ({
    validateApiKey: jest.fn(),
    trackUsage: jest.fn().mockResolvedValue(undefined)
}));

const mockSkipService = {
    getSegmentsWithFallback: jest.fn().mockResolvedValue([]),
    getSegments: jest.fn().mockResolvedValue([]),
    addSkipSegment: jest.fn().mockResolvedValue(null),
    getSegmentCount: jest.fn().mockResolvedValue(0),
    getSegmentsForShow: jest.fn().mockResolvedValue([]),
    getSegmentsForShowWithTimes: jest.fn().mockResolvedValue([]),
    getShowSegmentRows: jest.fn().mockResolvedValue([]),
    getSeasonStoreEpisodes: jest.fn().mockResolvedValue([]),
    getShowSegmentSummary: jest.fn().mockResolvedValue(null),
    buildShowSegmentSummary: jest.fn().mockResolvedValue(null),
    getShowCoverage: jest.fn().mockResolvedValue({ episodesWithSkips: 0, episodesTracked: 0, seasonsCovered: 0 }),
    getReviewQueue: jest.fn().mockResolvedValue([]),
    getReviewGroups: jest.fn().mockResolvedValue([]),
    getCurrentSegment: jest.fn().mockResolvedValue(null),
    voteSegment: jest.fn().mockResolvedValue(null)
};
jest.mock('../../src/services/skip-service', () => mockSkipService);

const mockCatalogService = {
    getShowByImdbId: jest.fn().mockResolvedValue(null),
    getShowMetaByImdbId: jest.fn().mockResolvedValue(null),
    getShowSeasonByImdbId: jest.fn().mockResolvedValue(null),
    searchCatalogTitles: jest.fn().mockResolvedValue([])
};
jest.mock('../../src/services/catalog', () => mockCatalogService);

const mockDurationObs = {
    recordObservation: jest.fn(),
    getMedianDuration: jest.fn().mockResolvedValue(null),
    getMedianDurations: jest.fn().mockResolvedValue(new Map())
};
jest.mock('../../src/services/duration-observations', () => mockDurationObs);

const apiKeyService = require('../../src/services/apiKey');
const v1Router = require('../../src/routes/v1');

const app = express();
app.use(express.json());
app.use('/api/v1', v1Router);

beforeEach(() => {
    jest.clearAllMocks();
    process.env.PUBLIC_READ_ENABLED = 'true';
    apiKeyService.validateApiKey.mockResolvedValue(null);
    mockDurationObs.getMedianDuration.mockResolvedValue(null);
});

afterEach(() => {
    delete process.env.PUBLIC_READ_ENABLED;
});

describe('GET /api/v1/search', () => {
    beforeEach(() => {
        mockCatalogService.searchCatalogTitles.mockResolvedValue([
            { imdbId: 'tt0903747', title: 'Breaking Bad', year: '2008', type: 'show', poster: 'bb.jpg', episodes: { '1:1': {}, '1:2': {}, '2:1': {} } },
            { imdbId: 'tt0000002', title: 'Breaking In', year: '2011', type: 'show', poster: null, episodes: {} }
        ]);
        mockSkipService.getShowCoverage.mockImplementation(async (imdbId) => {
            if (imdbId === 'tt0903747') return { episodesWithSkips: 2, episodesTracked: 3, seasonsCovered: 2 };
            return { episodesWithSkips: 0, episodesTracked: 0, seasonsCovered: 0 };
        });
    });

    it('returns player-shaped results with coverage computed from our data', async () => {
        const res = await request(app).get('/api/v1/search?q=breaking');
        expect(res.statusCode).toBe(200);
        expect(res.body.results).toHaveLength(2);
        expect(res.body.results[0]).toEqual({
            imdbId: 'tt0903747',
            title: 'Breaking Bad',
            year: '2008',
            // The stored stamp is the legacy 'show' spelling; the
            // API normalizes it to 'series' (and would override a
            // wrong 'movie' stamp for a doc with episodes).
            type: 'series',
            poster: 'bb.jpg',
            coverage: { episodesWithSkips: 2, episodesTracked: 3, seasonsCovered: 2 }
        });
        expect(res.body.results[1].poster).toBeNull();
        expect(res.body.results[1].coverage).toEqual({ episodesWithSkips: 0, episodesTracked: 0, seasonsCovered: 0 });
    });

    it('is catalog-only: results carry exactly the v1 fields, no provider merge fields', async () => {
        const res = await request(app).get('/api/v1/search?q=breaking');
        for (const r of res.body.results) {
            expect(Object.keys(r).sort()).toEqual(['coverage', 'imdbId', 'poster', 'title', 'type', 'year']);
            expect(r.inCatalog).toBeUndefined();
        }
        expect(mockCatalogService.searchCatalogTitles).toHaveBeenCalledWith('breaking', 20);
    });

    it('passes an explicit limit through and defaults to 20', async () => {
        await request(app).get('/api/v1/search?q=breaking&limit=5');
        expect(mockCatalogService.searchCatalogTitles).toHaveBeenCalledWith('breaking', 5);
    });

    it('coverage receives the catalog episode keys for the show', async () => {
        await request(app).get('/api/v1/search?q=breaking');
        expect(mockSkipService.getShowCoverage).toHaveBeenCalledWith('tt0903747', ['1:1', '1:2', '2:1']);
    });

    it('an empty query answers an empty result set without searching', async () => {
        const res = await request(app).get('/api/v1/search');
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({ results: [] });
        expect(mockCatalogService.searchCatalogTitles).not.toHaveBeenCalled();
    });
});

describe('GET /api/v1/shows/:imdbId/episodes skipTimes', () => {
    beforeEach(() => {
        mockCatalogService.getShowMetaByImdbId.mockResolvedValue({
            imdbId: 'tt0000001',
            title: 'Fixture Show',
            year: '2020',
            totalSegments: 3,
            episodes: { '1:1': { season: 1, episode: 1, count: 3 } }
        });
        mockSkipService.getShowSegmentRows.mockResolvedValue([
            { videoId: 'tt0000001:1:1', label: 'Intro', start: 10, end: 40, votes: 2, verified: true, source: 'external-source' },
            { videoId: 'tt0000001:1:1', label: 'Intro', start: 12, end: 44, votes: 9, verified: true, source: 'external-source' },
            { videoId: 'tt0000001:1:1', label: 'Intro', start: 1, end: 99, votes: 99, verified: false, source: 'external-source' },
            { videoId: 'tt0000001:1:1', label: 'Credits', start: 100, end: 200, votes: 5, verified: false, source: 'user' }
        ]);
    });

    it('adds skipTimes for the live labels only, picked verified + most votes', async () => {
        const res = await request(app).get('/api/v1/shows/tt0000001/episodes');
        expect(res.statusCode).toBe(200);
        const ep = res.body.episodes[0];
        // Intro is live (verified in the status list); the serving
        // pick is the 9-vote verified timing, not the 2-vote one and
        // never the 99-vote unverified one.
        expect(ep.skipTimes).toEqual({ Intro: { start: 12, end: 44 } });
        // Credits' only row is an unverified community submission:
        // it counts as in review, and skipTimes are picked from
        // verified rows of live labels only, so it earns no entry.
        expect(ep.skipTimes.Credits).toBeUndefined();
    });

    it('leaves every pre-existing field exactly as it was', async () => {
        const res = await request(app).get('/api/v1/shows/tt0000001/episodes');
        const ep = res.body.episodes[0];
        expect(ep.season).toBe(1);
        expect(ep.episode).toBe(1);
        expect(ep.segmentCount).toBe(3);
        expect(ep.live).toEqual(['Intro']);
        expect(ep.inReview).toEqual(['Credits']);
        expect(ep.unverified).toEqual([]);
        expect(ep.missing).toEqual(['Recap', 'Preview', 'Outro']);
        expect(ep.labels).toEqual(['Intro', 'Credits']);
        expect(res.body.title).toBe('Fixture Show');
    });
});

describe('GET /api/v1/segments/:imdbId/:season', () => {
    beforeEach(() => {
        // The season route reads the catalog through the
        // season slice: the mock reproduces the repository's
        // contract over the full fixture (seasons 1 and 2),
        // returning only the requested season's entries.
        const fullEpisodes = {
            '1:1': { season: 1, episode: 1 },
            '1:2': { season: 1, episode: 2 },
            '2:1': { season: 2, episode: 1 }
        };
        mockCatalogService.getShowSeasonByImdbId.mockImplementation(async (imdbId, season) => ({
            imdbId,
            episodes: Object.fromEntries(
                Object.entries(fullEpisodes).filter(([key]) => Number(key.split(':')[0]) === season)
            )
        }));
        // The store knows episodes 1 and 3 of this season (the
        // catalog above knows 1 and 2); the route unions the two.
        mockSkipService.getSeasonStoreEpisodes.mockResolvedValue([1, 3]);
        mockDurationObs.getMedianDurations.mockImplementation(async (ids) => new Map(ids.map((id) => [id, 2500])));
        mockSkipService.getSegments.mockImplementation(async (videoId) => {
            if (videoId === 'tt0000001:1:1') return [
                { videoId, start: 10, end: 40, label: 'Intro', votes: 3, verified: true, reportCount: 0, seriesSkip: false, createdAt: '2026-01-01T00:00:00.000Z', source: 'external-source', contributors: ['u1'], sourceDuration: 2543 },
                { videoId, start: 3000, end: 3100, label: 'Credits', votes: 1, verified: true, reportCount: 0, seriesSkip: false, createdAt: '2026-01-01T00:00:00.000Z' }
            ];
            if (videoId === 'tt0000001:1:2') return [
                { videoId, start: 5, end: 30, label: 'Intro', votes: 0, verified: false, reportCount: 0, seriesSkip: false, createdAt: '2026-01-02T00:00:00.000Z' }
            ];
            return [];
        });
        mockDurationObs.getMedianDuration.mockResolvedValue(2500);
    });

    it('groups serving segments by episode, then label, in the per-episode shape', async () => {
        const res = await request(app).get('/api/v1/segments/tt0000001/1');
        expect(res.statusCode).toBe(200);
        expect(res.body.imdbId).toBe('tt0000001');
        expect(res.body.season).toBe(1);
        expect(Object.keys(res.body.episodes)).toEqual(['1', '2']);
        const intro = res.body.episodes['1'].Intro[0];
        expect(intro).toMatchObject({ start: 10, end: 40, label: 'Intro', votes: 3, verified: true, videoId: 'tt0000001:1:1' });
        expect(res.body.episodes['1'].Credits).toHaveLength(1);
        expect(res.body.episodes['2'].Intro).toHaveLength(1);
    });

    it('attaches referenceDuration and durationObservations, strips source and contributors', async () => {
        const res = await request(app).get('/api/v1/segments/tt0000001/1');
        const intro = res.body.episodes['1'].Intro[0];
        expect(intro.referenceDuration).toBe(2543);
        expect(intro.durationObservations).toBe(2500);
        expect(intro.source).toBeUndefined();
        expect(intro.contributors).toBeUndefined();
        const credits = res.body.episodes['1'].Credits[0];
        expect(credits.referenceDuration).toBeNull();
        expect(credits.durationObservations).toBe(2500);
    });

    it('omits episodes with nothing serving and never queries other seasons', async () => {
        const res = await request(app).get('/api/v1/segments/tt0000001/1');
        expect(res.body.episodes['3']).toBeUndefined();
        const queried = mockSkipService.getSegments.mock.calls.map(c => c[0]);
        expect(queried).not.toContain('tt0000001:2:1');
        expect(queried.sort()).toEqual(['tt0000001:1:1', 'tt0000001:1:2', 'tt0000001:1:3']);
    });

    it('rejects a malformed IMDb ID and a malformed season', async () => {
        expect((await request(app).get('/api/v1/segments/xx123/1')).statusCode).toBe(400);
        expect((await request(app).get('/api/v1/segments/tt0000001/abc')).statusCode).toBe(400);
    });

    it('an unknown show answers 200 with an empty grouping', async () => {
        mockCatalogService.getShowSeasonByImdbId.mockResolvedValue(null);
        mockSkipService.getSeasonStoreEpisodes.mockResolvedValue([]);
        const res = await request(app).get('/api/v1/segments/tt9999999/1');
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({ imdbId: 'tt9999999', season: 1, episodes: {} });
    });
});

describe('GET /api/v1/segments/:videoId duration fields', () => {
    beforeEach(() => {
        mockSkipService.getSegmentsWithFallback.mockResolvedValue([
            { videoId: 'tt0903747:1:1', start: 228, end: 247, label: 'Intro', votes: 3, verified: true, reportCount: 0, seriesSkip: false, createdAt: '2026-01-01T00:00:00.000Z', source: 'external-source', contributors: ['u1'], sourceDuration: 2543.5 },
            { videoId: 'tt0903747:1:1', start: 3434, end: 3500, label: 'Outro', votes: 1, verified: true, reportCount: 0, seriesSkip: false, createdAt: '2026-01-01T00:00:00.000Z', source: 'user', contributors: [] }
        ]);
        mockDurationObs.getMedianDuration.mockResolvedValue(2540);
    });

    it('adds referenceDuration from the stored segment and the median observations', async () => {
        const res = await request(app).get('/api/v1/segments/tt0903747:1:1');
        expect(res.statusCode).toBe(200);
        expect(res.body[0].referenceDuration).toBe(2543.5);
        expect(res.body[0].durationObservations).toBe(2540);
        expect(res.body[1].referenceDuration).toBeNull();
        expect(res.body[1].durationObservations).toBe(2540);
        expect(mockDurationObs.getMedianDuration).toHaveBeenCalledWith('tt0903747:1:1');
    });

    it('keeps the pre-existing fields and the source/contributors stripping', async () => {
        const res = await request(app).get('/api/v1/segments/tt0903747:1:1');
        expect(res.body[0]).toMatchObject({ start: 228, end: 247, label: 'Intro', votes: 3, verified: true });
        expect(res.body[0].source).toBeUndefined();
        expect(res.body[0].contributors).toBeUndefined();
    });

    it('a median read failure still serves the segments, with null observations', async () => {
        mockDurationObs.getMedianDuration.mockRejectedValue(new Error('db down'));
        const res = await request(app).get('/api/v1/segments/tt0903747:1:1');
        expect(res.statusCode).toBe(200);
        expect(res.body[0].durationObservations).toBeNull();
        expect(res.body[0].referenceDuration).toBe(2543.5);
    });
});
