// Device-identity submissions on POST /api/v1/segments: a keyless client
// presenting X-Device-Id gets its segment stored UNVERIFIED (moderation
// queue) under a dev: identity derived from the ID hash. Keyed requests
// must fall through to the existing apiKeyAuth route untouched.

const express = require('express');
const request = require('supertest');
const crypto = require('crypto');

jest.mock('../../src/services/skip-service', () => ({
    addSkipSegment: jest.fn()
}));
jest.mock('../../src/services/user-service', () => ({
    updateUserStats: jest.fn().mockResolvedValue(undefined)
}));
jest.mock('../../src/middleware/apiAuth', () => ({
    apiKeyAuth: (req, res) => res.status(401).json({ error: 'api key required' }),
    publicReadAuth: (req, res, next) => next(),
    createRateLimiter: () => (req, res, next) => next(),
    requirePermission: () => (req, res, next) => next()
}));

const skipService = require('../../src/services/skip-service');
const v1Router = require('../../src/routes/v1');

const app = express();
app.use(express.json());
app.use('/api/v1', v1Router);

const DEVICE_ID = 'dev_' + 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
const EXPECTED_USER = 'dev:' + crypto.createHash('sha256').update(DEVICE_ID).digest('hex').substring(0, 32);

describe('POST /api/v1/segments with X-Device-Id', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        skipService.addSkipSegment.mockResolvedValue({ start: 10, end: 28, label: 'Intro', verified: false });
    });

    it('stores the segment under the hashed dev: identity', async () => {
        const res = await request(app)
            .post('/api/v1/segments')
            .set('X-Device-Id', DEVICE_ID)
            .send({ videoId: 'tt0903747:1:1', start: 10, end: 28, label: 'Intro' });
        expect(res.statusCode).toBe(201);
        expect(res.body.status).toBe('pending');
        expect(skipService.addSkipSegment).toHaveBeenCalledWith('tt0903747:1:1', 10, 28, 'Intro', EXPECTED_USER, false, { sourceDuration: undefined });
    });

    it('rejects a malformed device ID and invalid payloads', async () => {
        const badId = await request(app)
            .post('/api/v1/segments')
            .set('X-Device-Id', 'dev_short')
            .send({ videoId: 'tt0903747:1:1', start: 10, end: 28 });
        expect(badId.statusCode).toBe(400);

        const badVideo = await request(app)
            .post('/api/v1/segments')
            .set('X-Device-Id', DEVICE_ID)
            .send({ videoId: 'not-an-imdb-id', start: 10, end: 28 });
        expect(badVideo.statusCode).toBe(400);

        const badTimes = await request(app)
            .post('/api/v1/segments')
            .set('X-Device-Id', DEVICE_ID)
            .send({ videoId: 'tt0903747:1:1', start: 28, end: 10 });
        expect(badTimes.statusCode).toBe(400);

        const tooLong = await request(app)
            .post('/api/v1/segments')
            .set('X-Device-Id', DEVICE_ID)
            .send({ videoId: 'tt0903747:1:1', start: 0, end: 90000 });
        expect(tooLong.statusCode).toBe(400);
        expect(skipService.addSkipSegment).not.toHaveBeenCalled();
    });

    it('reports duplicates with 409', async () => {
        skipService.addSkipSegment.mockResolvedValue(null);
        const res = await request(app)
            .post('/api/v1/segments')
            .set('X-Device-Id', DEVICE_ID)
            .send({ videoId: 'tt0903747:1:1', start: 10, end: 28 });
        expect(res.statusCode).toBe(409);
    });

    it('falls through to the keyed route when an API key is present or no device header is sent', async () => {
        const keyed = await request(app)
            .post('/api/v1/segments')
            .set('X-Device-Id', DEVICE_ID)
            .set('x-api-key', 'some-key')
            .send({ videoId: 'tt0903747:1:1', start: 10, end: 28 });
        expect(keyed.statusCode).toBe(401);
        expect(skipService.addSkipSegment).not.toHaveBeenCalled();

        const anonymous = await request(app)
            .post('/api/v1/segments')
            .send({ videoId: 'tt0903747:1:1', start: 10, end: 28 });
        expect(anonymous.statusCode).toBe(401);
    });
});
