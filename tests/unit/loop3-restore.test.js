// Loop 3 — the deploy36 rebuild dropped every event-recording call
// from v1.js / api.js / submissions.js (lookup events stopped dead at
// the deploy36 swap, 2026-12-21T19:17Z) plus the Phase 0 door
// semantics on the v1 POST routes. These tests pin the restoration.

jest.mock('../../src/services/events', () => ({
    recordFromRequest: jest.fn(),
    record: jest.fn(),
    sourcesForSegments: jest.fn(() => []),
    clientFor: jest.fn(() => 'unknown'),
    CLIENT_TYPES: ['stremio', 'jellyfin', 'emby', 'extension', 'kodi', 'mpv', 'api-direct', 'web', 'unknown'],
    visitorHashForActor: jest.fn(() => 'hash')
}));
jest.mock('../../src/services/skip-service', () => ({
    getSegments: jest.fn().mockResolvedValue([]),
    getSegmentsWithFallback: jest.fn().mockResolvedValue([]),
    addSkipSegment: jest.fn(),
    reportSegment: jest.fn().mockResolvedValue(undefined),
    getPendingModeration: jest.fn().mockResolvedValue({ pending: [], reported: [] }),
    resolveModeration: jest.fn().mockResolvedValue(true),
    resolveModerationBulk: jest.fn().mockResolvedValue(2)
}));
jest.mock('../../src/services/user-service', () => ({
    updateUserStats: jest.fn().mockResolvedValue(undefined),
    getUserToken: jest.fn().mockResolvedValue({ token: 'tok', timestamp: 1, nonce: 'n' }),
    incrementSavedTime: jest.fn().mockResolvedValue(undefined),
    storeUserToken: jest.fn().mockResolvedValue(undefined)
}));
jest.mock('../../src/middleware/apiAuth', () => ({
    apiKeyAuth: (req, res, next) => { req.apiKey = { userId: 'tester' }; next(); },
    publicReadAuth: (req, res, next) => next(),
    clientIp: () => 'test-ip',
    createRateLimiter: () => (req, res, next) => next(),
    requirePermission: () => (req, res, next) => next()
}));
jest.mock('../../src/middleware/debridAuth', () => ({
    requireDebridAuth: (req, res, next) => { req.userId = 'rd:tester'; next(); },
    sessionOrDebridAuth: (req, res, next) => { req.userId = 'rd:tester'; next(); },
    verifyDebridKey: jest.fn().mockResolvedValue(true),
    DEBRID_PROVIDERS: {}
}));
jest.mock('../../src/utils/auth', () => ({
    generateUserToken: jest.fn(),
    verifyUserToken: jest.fn().mockReturnValue(true)
}));

const express = require('express');
const request = require('supertest');
const eventsService = require('../../src/services/events');
const skipService = require('../../src/services/skip-service');

const app = express();
app.use(express.json());
app.use('/api/v1', require('../../src/routes/v1'));
app.use('/api', require('../../src/routes/submissions'));

const validationError = (msg) => Object.assign(new Error(msg), { isValidationError: true });

describe('Loop 3 — event recording restored', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        process.env.VALIDATION_V2 = 'true';
    });
    afterEach(() => { delete process.env.VALIDATION_V2; });

    it('GET /api/v1/segments records a lookup event', async () => {
        skipService.getSegmentsWithFallback.mockResolvedValue([
            { start: 1, end: 90, label: 'Intro', source: 'external-source-b', contributors: ['x'] }
        ]);
        const res = await request(app).get('/api/v1/segments/tt0903747:1:1');
        expect(res.status).toBe(200);
        expect(eventsService.recordFromRequest).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'lookup', endpoint: '/api/v1/segments', hit: true, videoId: 'tt0903747:1:1' }),
            expect.anything(), '/api/v1/segments');
    });

    it('GET /api/v1/skipSegments records a lookup with SponsorBlock status semantics', async () => {
        skipService.getSegmentsWithFallback.mockResolvedValue([]);
        const res = await request(app).get('/api/v1/skipSegments').query({ videoID: 'tt0903747:1:1' });
        expect(res.status).toBe(404);
        expect(eventsService.recordFromRequest).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'lookup', endpoint: '/api/v1/skipSegments', hit: false, status: 404 }),
            expect.anything(), '/api/v1/skipSegments');
    });

    it('device POST accepts a kitsu ID under VALIDATION_V2 and records the submit', async () => {
        skipService.addSkipSegment.mockResolvedValue({ start: 1, end: 90, label: 'Intro' });
        const res = await request(app)
            .post('/api/v1/segments')
            .set('x-device-id', 'dev_' + 'a'.repeat(32))
            .send({ videoId: 'kitsu:123:4', start: 1, end: 90, label: 'Intro' });
        expect(res.status).toBe(201);
        expect(eventsService.recordFromRequest).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'submit', auth: 'device', client: 'extension' }),
            expect.anything(), '/api/v1/segments');
    });

    it('device POST maps a service validation error to 400, not 500', async () => {
        skipService.addSkipSegment.mockRejectedValue(validationError('Unknown label'));
        const res = await request(app)
            .post('/api/v1/segments')
            .set('x-device-id', 'dev_' + 'a'.repeat(32))
            .send({ videoId: 'tt0903747:1:1', start: 1, end: 90, label: 'Bogus' });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('Unknown label');
    });

    it('/api/submit maps a service validation error to 400 and records successful submits', async () => {
        skipService.addSkipSegment.mockRejectedValue(validationError('Bad times'));
        const bad = await request(app)
            .post('/api/submit')
            .send({ imdbID: 'tt0903747', season: 1, episode: 1, start: 10, end: 90, label: 'Intro' });
        expect(bad.status).toBe(400);
        expect(bad.body.error).toBe('Bad times');

        jest.clearAllMocks();
        skipService.addSkipSegment.mockResolvedValue({ start: 10, end: 90, label: 'Intro' });
        const ok = await request(app)
            .post('/api/submit')
            .send({ imdbID: 'tt0903747', season: 1, episode: 1, start: 10, end: 90, label: 'Intro' });
        expect(ok.status).toBe(200);
        expect(eventsService.recordFromRequest).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'submit', endpoint: '/api/submit', videoId: 'tt0903747:1:1' }),
            expect.anything(), '/api/submit');
    });
});
