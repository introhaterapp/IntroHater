// Route-level coverage for anime ID reads on the v1 segment
// endpoints: the prefixed forms (mal: / anilist:), the query
// parameter forms (mal_id / anilist_id + episode), SponsorBlock
// UUID parity with the IMDb route, and pass-through behavior for
// unmapped IDs and plain IMDb IDs.
//
// The anime ID service runs for real on top of a mocked map
// repository; the segment service is mocked with canned segments
// keyed by IMDb episode ID, so a correct translation is visible
// as the exact ID the segment service receives.

const express = require('express');
const request = require('supertest');

jest.mock('../../src/middleware/apiAuth', () => ({
    apiKeyAuth: (req, res, next) => next(),
    publicReadAuth: (req, res, next) => next(),
    createRateLimiter: () => (req, res, next) => next(),
    requirePermission: () => (req, res, next) => next()
}));

const SEGMENTS = {
    'tt22248376:1:1': [{ videoId: 'tt22248376:1:1', start: 95, end: 150, label: 'Intro', votes: 3, verified: false, createdAt: '2026-12-01T00:00:00.000Z' }],
    'tt22248376:1:2': [{ videoId: 'tt22248376:1:2', start: 90, end: 140, label: 'Intro', votes: 1, verified: false, createdAt: '2026-12-01T00:00:00.000Z' }],
    'tt12343534:1:1': [{ videoId: 'tt12343534:1:1', start: 0, end: 89, label: 'Intro', votes: 5, verified: true, createdAt: '2026-12-01T00:00:00.000Z' }],
    'tt12343534:2:1': [{ videoId: 'tt12343534:2:1', start: 1400, end: 1470, label: 'Outro', votes: 2, verified: false, createdAt: '2026-12-01T00:00:00.000Z' }]
};

jest.mock('../../src/services/skip-service', () => ({
    getSegmentsWithFallback: jest.fn(async (id) => SEGMENTS[id] || []),
    getSegments: jest.fn(async () => []),
    getShowSegmentSummary: jest.fn(async () => null)
}));

jest.mock('../../src/services/user-service', () => ({}));
jest.mock('../../src/services/catalog', () => ({}));
jest.mock('../../src/services/events', () => ({
    recordFromRequest: jest.fn(),
    clientFor: jest.fn(() => 'unknown'),
    sourcesForSegments: jest.fn(() => [])
}));
jest.mock('../../src/services/duration-observations', () => ({
    recordObservation: jest.fn(),
    getMedianDuration: jest.fn(async () => null)
}));

jest.mock('../../src/repositories/anime-id-map.repository', () => {
    const docs = [
        { malId: 52991, anilistId: 154587, imdbId: 'tt22248376', season: 1, type: 'TV' },
        { malId: 40748, anilistId: 113415, imdbId: 'tt12343534', season: 1, type: 'TV' },
        { malId: 51009, anilistId: 145064, imdbId: 'tt12343534', season: 2, type: 'TV' }
    ];
    return {
        findByMalId: jest.fn(async (id) => docs.find(d => d.malId === id) || null),
        findByAnilistId: jest.fn(async (id) => docs.find(d => d.anilistId === id) || null),
        getMeta: jest.fn(async () => ({ refreshedAt: new Date() })),
        countEntries: jest.fn(async () => docs.length),
        replaceEntries: jest.fn(async () => { })
    };
});
jest.mock('axios');

const skipService = require('../../src/services/skip-service');
const v1Router = require('../../src/routes/v1');

const app = express();
app.use(express.json());
app.use('/api/v1', v1Router);

beforeEach(() => {
    jest.clearAllMocks();
    skipService.getSegmentsWithFallback.mockImplementation(async (id) => SEGMENTS[id] || []);
});

describe('GET /api/v1/segments/:videoId with anime IDs', () => {
    it('answers a MAL ID exactly like the IMDb ID it maps to', async () => {
        const viaImdb = await request(app).get('/api/v1/segments/tt22248376:1:1');
        const viaMal = await request(app).get('/api/v1/segments/mal:52991:1');
        expect(viaMal.statusCode).toBe(200);
        expect(viaMal.body).toEqual(viaImdb.body);
        expect(skipService.getSegmentsWithFallback).toHaveBeenCalledWith('tt22248376:1:1', expect.anything());
    });

    it('answers an AniList ID for a later season entry', async () => {
        const res = await request(app).get('/api/v1/segments/anilist:145064:1');
        expect(res.statusCode).toBe(200);
        expect(res.body).toHaveLength(1);
        expect(skipService.getSegmentsWithFallback).toHaveBeenCalledWith('tt12343534:2:1', expect.anything());
    });

    it('passes an unmapped anime ID through as an unknown ID', async () => {
        const res = await request(app).get('/api/v1/segments/mal:999999:1');
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual([]);
        expect(skipService.getSegmentsWithFallback).toHaveBeenCalledWith('mal:999999:1', expect.anything());
    });

    it('leaves IMDb IDs untouched', async () => {
        const res = await request(app).get('/api/v1/segments/tt0903747:1:1');
        expect(res.statusCode).toBe(200);
        expect(skipService.getSegmentsWithFallback).toHaveBeenCalledWith('tt0903747:1:1', expect.anything());
    });
});

describe('GET /api/v1/segments (anime query form)', () => {
    it('resolves mal_id + episode', async () => {
        const res = await request(app).get('/api/v1/segments?mal_id=52991&episode=2');
        expect(res.statusCode).toBe(200);
        expect(res.body).toHaveLength(1);
        expect(skipService.getSegmentsWithFallback).toHaveBeenCalledWith('tt22248376:1:2', expect.anything());
    });

    it('resolves anilist_id + episode', async () => {
        const res = await request(app).get('/api/v1/segments?anilist_id=113415&episode=1');
        expect(res.statusCode).toBe(200);
        expect(skipService.getSegmentsWithFallback).toHaveBeenCalledWith('tt12343534:1:1', expect.anything());
    });

    it('rejects missing, doubled and malformed parameters with the existing 400 shape', async () => {
        for (const url of ['/api/v1/segments', '/api/v1/segments?mal_id=52991&anilist_id=154587&episode=1',
            '/api/v1/segments?mal_id=abc&episode=1', '/api/v1/segments?mal_id=52991&episode=0']) {
            const res = await request(app).get(url);
            expect(res.statusCode).toBe(400);
            expect(res.body).toEqual({ error: 'Invalid videoId' });
        }
    });
});

describe('GET /api/v1/skipSegments with anime IDs', () => {
    it('produces SponsorBlock output identical to the IMDb route, UUIDs included', async () => {
        const viaImdb = await request(app).get('/api/v1/skipSegments?videoID=tt12343534:2:1');
        const viaMal = await request(app).get('/api/v1/skipSegments?videoID=mal:51009:1');
        expect(viaMal.statusCode).toBe(200);
        expect(viaMal.body).toEqual(viaImdb.body);
    });

    it('accepts the mal_id query form', async () => {
        const res = await request(app).get('/api/v1/skipSegments?mal_id=40748&episode=1');
        expect(res.statusCode).toBe(200);
        expect(skipService.getSegmentsWithFallback).toHaveBeenCalledWith('tt12343534:1:1', expect.anything());
    });

    it('keeps the existing errors: missing ID is a 400, malformed anime params are a 400, unmapped is a 404', async () => {
        const missing = await request(app).get('/api/v1/skipSegments');
        expect(missing.statusCode).toBe(400);
        expect(missing.body).toEqual({ error: "Query parameter 'videoID' is required" });

        const malformed = await request(app).get('/api/v1/skipSegments?mal_id=abc&episode=1');
        expect(malformed.statusCode).toBe(400);
        expect(malformed.body).toEqual({ error: 'Invalid videoID' });

        const unmapped = await request(app).get('/api/v1/skipSegments?videoID=mal:999999:1');
        expect(unmapped.statusCode).toBe(404);
    });
});
