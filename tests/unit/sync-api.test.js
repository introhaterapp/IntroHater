const express = require('express');
const request = require('supertest');

// ETag/Last-Modified conditional responses on segment reads, plus the
// removal of the B-8 bulk export / delta sync endpoints (owner decision
// Dec 17, 2026: no bulk export of the database).

jest.mock('../../src/services/apiKey', () => ({
    validateApiKey: jest.fn(),
    trackUsage: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('../../src/services/skip-service', () => ({
    getSegments: jest.fn().mockResolvedValue([
        { start: 0, end: 90, label: 'Intro', votes: 2, verified: false, createdAt: '2026-01-01T00:00:00.000Z' }
    ]),
    getSegmentsWithFallback: jest.fn().mockResolvedValue([
        { start: 0, end: 90, label: 'Intro', votes: 2, verified: false, createdAt: '2026-01-01T00:00:00.000Z' }
    ]),
    addSkipSegment: jest.fn().mockResolvedValue({ videoId: 'tt0000001', start: 0, end: 10 }),
    getSegmentCount: jest.fn().mockResolvedValue(3)
}));

const apiKeyService = require('../../src/services/apiKey');
const v1Router = require('../../src/routes/v1');

const app = express();
app.use(express.json());
app.use('/api/v1', v1Router);

const READ_KEY = { _id: 'key-read', userId: 'u1', permissions: ['read:segments', 'read:stats'] };

beforeEach(() => {
    jest.clearAllMocks();
    apiKeyService.validateApiKey.mockImplementation(async (key) => key === 'read-key' ? READ_KEY : null);
});

describe('bulk export / delta sync endpoints are removed', () => {
    // With the routes gone, /segments/export and /segments/changes fall
    // through to the per-show lookup as if "export"/"changes" were a
    // show id: no envelope, no store dump, nothing to page through.
    it('GET /api/v1/segments/export no longer returns the store envelope', async () => {
        const keyed = await request(app)
            .get('/api/v1/segments/export')
            .set('x-api-key', 'read-key');
        expect(keyed.body.total).toBeUndefined();
        expect(keyed.body.nextCursor).toBeUndefined();

        const keyless = await request(app).get('/api/v1/segments/export');
        expect(keyless.statusCode).toBe(401);
    });

    it('GET /api/v1/segments/changes no longer returns the store envelope', async () => {
        const keyed = await request(app)
            .get('/api/v1/segments/changes?since=2026-06-01T00:00:00.000Z')
            .set('x-api-key', 'read-key');
        expect(keyed.body.total).toBeUndefined();
        expect(keyed.body.nextCursor).toBeUndefined();

        const keyless = await request(app).get('/api/v1/segments/changes?since=2026-06-01T00:00:00.000Z');
        expect(keyless.statusCode).toBe(401);
    });
});

describe('ETag on GET /api/v1/segments/:videoId (B-8)', () => {
    it('sends ETag + Last-Modified and answers 304 to If-None-Match', async () => {
        const first = await request(app)
            .get('/api/v1/segments/tt0000001:1:1')
            .set('x-api-key', 'read-key');
        expect(first.statusCode).toBe(200);
        expect(first.headers.etag).toBeTruthy();
        expect(first.headers['last-modified']).toBeTruthy();

        const second = await request(app)
            .get('/api/v1/segments/tt0000001:1:1')
            .set('x-api-key', 'read-key')
            .set('if-none-match', first.headers.etag);
        expect(second.statusCode).toBe(304);
    });

    it('answers 304 to If-Modified-Since at/after Last-Modified', async () => {
        const first = await request(app)
            .get('/api/v1/segments/tt0000001:1:1')
            .set('x-api-key', 'read-key');
        const res = await request(app)
            .get('/api/v1/segments/tt0000001:1:1')
            .set('x-api-key', 'read-key')
            .set('if-modified-since', first.headers['last-modified']);
        expect(res.statusCode).toBe(304);
    });
});
