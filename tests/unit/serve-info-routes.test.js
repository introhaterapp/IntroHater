// Serve info (arm107) — the fields reach the wire on all three
// public read routes, and each route asks the service for the info
// variant. The segment service is mocked with canned segments that
// already carry confidence/submissionCount, so what is pinned here
// is the routing and translation: the v1 native read passes the
// fields through, the SponsorBlock translation copies them onto
// its fixed-shape objects, and the legacy /api read passes them
// through too.

const express = require('express');
const request = require('supertest');

jest.mock('../../src/middleware/apiAuth', () => ({
    apiKeyAuth: (req, res, next) => next(),
    publicReadAuth: (req, res, next) => next(),
    createRateLimiter: () => (req, res, next) => next(),
    requirePermission: () => (req, res, next) => next()
}));

const CANNED = [
    { videoId: 'tt0000007:1:1', start: 0, end: 93, label: 'Intro', votes: 1, verified: true, createdAt: '2026-12-01T00:00:00.000Z', confidence: 0.75, submissionCount: 2 },
    { videoId: 'tt0000007:1:1', start: 1460, end: 1550, label: 'Credits', votes: 1, verified: true, createdAt: '2026-12-01T00:00:00.000Z', confidence: 0.7, submissionCount: 1 }
];

jest.mock('../../src/services/skip-service', () => ({
    getSegmentsWithFallback: jest.fn(async () => JSON.parse(JSON.stringify(CANNED))),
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
jest.mock('../../src/services/anime-id-map', () => ({
    resolveReadId: jest.fn(async (id) => id),
    getEntriesForImdbId: jest.fn(async () => [])
}));
jest.mock('../../src/services/scraper-health', () => ({}));
jest.mock('../../src/utils/data-provider', () => ({
    searchWithProvider: jest.fn(),
    fetchMetadataFromProvider: jest.fn()
}));
jest.mock('../../src/middleware/debridAuth', () => ({
    verifyDebridKey: jest.fn(),
    getProvider: jest.fn()
}));
jest.mock('../../src/routes/stats', () => require('express').Router());
jest.mock('../../src/routes/moderation', () => require('express').Router());
jest.mock('../../src/routes/submissions', () => require('express').Router());
jest.mock('axios');

const skipService = require('../../src/services/skip-service');
const v1Router = require('../../src/routes/v1');
const legacyRouter = require('../../src/routes/api');

const app = express();
app.use(express.json());
app.use('/api/v1', v1Router);
app.use('/api', legacyRouter);

beforeEach(() => {
    jest.clearAllMocks();
    skipService.getSegmentsWithFallback.mockImplementation(async () => JSON.parse(JSON.stringify(CANNED)));
});

describe('serve info on the read routes', () => {
    it('GET /api/v1/segments/:videoId carries both fields and asks for the info variant', async () => {
        const res = await request(app).get('/api/v1/segments/tt0000007:1:1');
        expect(res.statusCode).toBe(200);
        expect(res.body[0]).toMatchObject({ confidence: 0.75, submissionCount: 2 });
        expect(res.body[1]).toMatchObject({ confidence: 0.7, submissionCount: 1 });
        expect(skipService.getSegmentsWithFallback).toHaveBeenCalledWith('tt0000007:1:1',
            expect.objectContaining({ withInfo: true }));
    });

    it('GET /api/v1/skipSegments carries both fields on the SponsorBlock objects', async () => {
        const res = await request(app).get('/api/v1/skipSegments?videoID=tt0000007:1:1');
        expect(res.statusCode).toBe(200);
        const intro = res.body.find(s => s.category === 'intro');
        expect(intro).toMatchObject({ confidence: 0.75, submissionCount: 2 });
        const outro = res.body.find(s => s.category === 'outro');
        expect(outro).toMatchObject({ confidence: 0.7, submissionCount: 1 });
        expect(skipService.getSegmentsWithFallback).toHaveBeenCalledWith('tt0000007:1:1',
            expect.objectContaining({ withInfo: true }));
    });

    it('GET /api/segments/:videoId (legacy) carries both fields and asks for the info variant', async () => {
        const res = await request(app).get('/api/segments/tt0000007:1:1');
        expect(res.statusCode).toBe(200);
        expect(res.body[0]).toMatchObject({ confidence: 0.75, submissionCount: 2 });
        expect(skipService.getSegmentsWithFallback).toHaveBeenCalledWith('tt0000007:1:1',
            expect.objectContaining({ withInfo: true }));
    });
});
