const express = require('express');
const request = require('supertest');

// B-8: bulk export + delta sync endpoints for external services, plus
// ETag/Last-Modified conditional responses on segment reads.

const SEGMENTS = [
    { videoId: 'tt0000001:1:1', start: 0, end: 90, label: 'Intro', votes: 2, verified: false, seriesSkip: false, createdAt: '2026-01-01T00:00:00.000Z' },
    { videoId: 'tt0000001:1:2', start: 0, end: 85, label: 'Intro', votes: 1, verified: false, seriesSkip: false, createdAt: '2026-06-01T00:00:00.000Z' },
    { videoId: 'tt0000002', start: 300, end: 330, label: 'Outro', votes: 0, verified: true, seriesSkip: false, createdAt: '2026-12-01T00:00:00.000Z' }
];

jest.mock('../../src/services/apiKey', () => ({
    validateApiKey: jest.fn(),
    trackUsage: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('../../src/services/skip-service', () => ({
    getSegments: jest.fn().mockResolvedValue([
        { start: 0, end: 90, label: 'Intro', votes: 2, verified: false, createdAt: '2026-01-01T00:00:00.000Z' }
    ]),
    addSkipSegment: jest.fn().mockResolvedValue({ videoId: 'tt0000001', start: 0, end: 10 }),
    getSegmentCount: jest.fn().mockResolvedValue(3),
    getAllSegmentsFlat: jest.fn().mockResolvedValue(SEGMENTS),
    getSegmentsSince: jest.fn(async (since) => SEGMENTS.filter(s => new Date(s.createdAt) >= since))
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

describe('GET /api/v1/segments/export (B-8)', () => {
    it('returns the full store in an envelope with pagination', async () => {
        const res = await request(app)
            .get('/api/v1/segments/export?limit=2')
            .set('x-api-key', 'read-key');
        expect(res.statusCode).toBe(200);
        expect(res.body.total).toBe(3);
        expect(res.body.count).toBe(2);
        expect(res.body.nextCursor).toBe(2);
        expect(res.body.segments[0].videoId).toBe('tt0000001:1:1');

        const page2 = await request(app)
            .get('/api/v1/segments/export?limit=2&cursor=2')
            .set('x-api-key', 'read-key');
        expect(page2.body.count).toBe(1);
        expect(page2.body.nextCursor).toBeNull();
    });

    it('requires authentication and the read permission', async () => {
        const res = await request(app).get('/api/v1/segments/export');
        expect(res.statusCode).toBe(401);
    });

    it('is not shadowed by /segments/:videoId', async () => {
        const res = await request(app)
            .get('/api/v1/segments/export')
            .set('x-api-key', 'read-key');
        expect(res.statusCode).toBe(200);
        expect(res.body.segments).toBeDefined();
    });

    it('sends an ETag and honors If-None-Match with 304', async () => {
        const first = await request(app)
            .get('/api/v1/segments/export')
            .set('x-api-key', 'read-key');
        expect(first.headers.etag).toBeTruthy();

        const second = await request(app)
            .get('/api/v1/segments/export')
            .set('x-api-key', 'read-key')
            .set('if-none-match', first.headers.etag);
        expect(second.statusCode).toBe(304);
    });
});

describe('GET /api/v1/segments/changes (B-8)', () => {
    it('returns only segments created at/after `since`', async () => {
        const res = await request(app)
            .get('/api/v1/segments/changes?since=2026-06-01T00:00:00.000Z')
            .set('x-api-key', 'read-key');
        expect(res.statusCode).toBe(200);
        expect(res.body.total).toBe(2);
        expect(res.body.segments.every(s => s.createdAt >= '2026-06-01')).toBe(true);
    });

    it('rejects a missing or invalid `since` with 400', async () => {
        const missing = await request(app)
            .get('/api/v1/segments/changes')
            .set('x-api-key', 'read-key');
        expect(missing.statusCode).toBe(400);

        const invalid = await request(app)
            .get('/api/v1/segments/changes?since=not-a-date')
            .set('x-api-key', 'read-key');
        expect(invalid.statusCode).toBe(400);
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
