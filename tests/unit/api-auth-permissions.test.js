const express = require('express');
const request = require('supertest');

// Regression tests for the v1 permission-ordering bug: apiKeyAuth runs via
// router.use() before requirePermission() declares what a route needs, so
// the old design (stash req.requiredPermissions for apiKeyAuth to check)
// never enforced anything and read-only keys could write segments.

jest.mock('../../src/services/apiKey', () => ({
    validateApiKey: jest.fn(),
    trackUsage: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('../../src/services/skip-service', () => ({
    getSegments: jest.fn().mockResolvedValue([]),
    addSkipSegment: jest.fn().mockResolvedValue({ videoId: 'tt0000001', start: 0, end: 10 }),
    getSegmentCount: jest.fn().mockResolvedValue(42)
}));

const apiKeyService = require('../../src/services/apiKey');
const v1Router = require('../../src/routes/v1');

const app = express();
app.use(express.json());
app.use('/api/v1', v1Router);

const READ_ONLY_KEY = { _id: 'key-read', userId: 'u1', permissions: ['read:segments', 'read:stats'] };
const WRITE_KEY = { _id: 'key-write', userId: 'u2', permissions: ['read:segments', 'read:stats', 'write:segments'] };

beforeEach(() => {
    jest.clearAllMocks();
    apiKeyService.validateApiKey.mockImplementation(async (key) => {
        if (key === 'read-key') return READ_ONLY_KEY;
        if (key === 'write-key') return WRITE_KEY;
        return null;
    });
});

describe('v1 API permission enforcement', () => {
    it('rejects requests without an API key', async () => {
        const res = await request(app).get('/api/v1/segments/tt0000001');
        expect(res.statusCode).toBe(401);
    });

    it('rejects an invalid API key', async () => {
        const res = await request(app)
            .get('/api/v1/segments/tt0000001')
            .set('x-api-key', 'nope');
        expect(res.statusCode).toBe(401);
    });

    it('allows a read-only key to read segments', async () => {
        const res = await request(app)
            .get('/api/v1/segments/tt0000001')
            .set('x-api-key', 'read-key');
        expect(res.statusCode).toBe(200);
        expect(Array.isArray(res.body)).toBe(true);
    });

    it('blocks a read-only key from writing segments (the bug)', async () => {
        const res = await request(app)
            .post('/api/v1/segments')
            .set('x-api-key', 'read-key')
            .send({ videoId: 'tt0000001', start: 0, end: 10 });
        expect(res.statusCode).toBe(403);
    });

    it('blocks the public read-only mpv key from writing segments', async () => {
        const res = await request(app)
            .post('/api/v1/segments')
            .set('x-api-key', 'introhater_mpv_client')
            .send({ videoId: 'tt0000001', start: 0, end: 10 });
        expect(res.statusCode).toBe(403);
    });

    it('allows the public mpv key to read segments', async () => {
        const res = await request(app)
            .get('/api/v1/segments/tt0000001')
            .set('x-api-key', 'introhater_mpv_client');
        expect(res.statusCode).toBe(200);
    });

    it('allows a write key to submit a segment', async () => {
        const res = await request(app)
            .post('/api/v1/segments')
            .set('x-api-key', 'write-key')
            .send({ videoId: 'tt0000001', start: 0, end: 10 });
        expect(res.statusCode).toBe(201);
    });

    it('blocks a segments-only key from stats it has no permission for', async () => {
        apiKeyService.validateApiKey.mockImplementation(async (key) => {
            if (key === 'seg-only') return { _id: 'key-seg', userId: 'u3', permissions: ['read:segments'] };
            return null;
        });
        const res = await request(app)
            .get('/api/v1/stats')
            .set('x-api-key', 'seg-only');
        expect(res.statusCode).toBe(403);
    });
});
