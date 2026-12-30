// Coverage-only route (arm117): GET /api/v1/shows/:imdbId/coverage
// serves the four shared coverage figures without the episodes
// payload, for the catalog quick-look. The route is a thin shell
// over skipService.getShowCoverageFull (the same assembly and the
// same utils/coverage derivation the episodes payload, the show
// page header, and search all read), so these tests pin the
// shell: the happy path shape, the 404 for a show neither baked
// store knows (mirroring the episodes route), the 400 for a
// malformed ID, and the ID normalization. Mock set mirrors
// show-summary-routes.test.js.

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
    getSeasonSegmentsBatched: jest.fn().mockResolvedValue(null),
    getShowSegmentSummary: jest.fn().mockResolvedValue(null),
    buildShowSegmentSummary: jest.fn().mockResolvedValue(null),
    getShowCoverage: jest.fn().mockResolvedValue({ episodesWithSkips: 0, episodesTracked: 0, seasonsCovered: 0 }),
    getShowCoverageFull: jest.fn().mockResolvedValue(null),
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

const FULL = { episodesTracked: 4006, episodesWithTimings: 2698, seasonsCovered: 24, totalSegments: 14231 };

beforeEach(() => {
    jest.clearAllMocks();
    process.env.PUBLIC_READ_ENABLED = 'true';
    apiKeyService.validateApiKey.mockResolvedValue(null);
    mockSkipService.getShowCoverageFull.mockResolvedValue(FULL);
});

afterEach(() => {
    delete process.env.PUBLIC_READ_ENABLED;
});

describe('GET /api/v1/shows/:imdbId/coverage', () => {
    it('serves the four figures under the show id', async () => {
        const res = await request(app).get('/api/v1/shows/tt0388629/coverage');
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({ imdbId: 'tt0388629', coverage: FULL });
        expect(mockSkipService.getShowCoverageFull).toHaveBeenCalledWith('tt0388629');
    });

    it('lowercases the ID before the lookup', async () => {
        const res = await request(app).get('/api/v1/shows/TT0388629/coverage');
        expect(res.statusCode).toBe(200);
        expect(mockSkipService.getShowCoverageFull).toHaveBeenCalledWith('tt0388629');
    });

    it('404s for a show the baked stores do not know', async () => {
        mockSkipService.getShowCoverageFull.mockResolvedValue(null);
        const res = await request(app).get('/api/v1/shows/tt9999999/coverage');
        expect(res.statusCode).toBe(404);
        expect(res.body).toEqual({ error: 'Show not in the catalog yet' });
    });

    it('400s for a malformed ID and never calls the service', async () => {
        const res = await request(app).get('/api/v1/shows/not-an-id/coverage');
        expect(res.statusCode).toBe(400);
        expect(mockSkipService.getShowCoverageFull).not.toHaveBeenCalled();
    });
});
