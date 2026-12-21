process.env.TOKEN_SECRET = 'test-secret-for-track-skip';

const express = require('express');
const request = require('supertest');

// Regression tests for POST /api/track/skip: the handler used to call
// verifyUserToken(userId, token) without the timestamp/nonce the verifier
// requires, so every call returned 401 and the endpoint could never work.

jest.mock('../../src/middleware/debridAuth', () => ({
    requireDebridAuth: (req, res, next) => next(),
    sessionOrDebridAuth: (req, res, next) => next()
}));

jest.mock('../../src/services/skip-service', () => ({
    reportSegment: jest.fn(),
    addSkipSegment: jest.fn()
}));

const mockTokenStore = new Map();
jest.mock('../../src/services/user-service', () => ({
    updateUserStats: jest.fn().mockResolvedValue(undefined),
    incrementSavedTime: jest.fn().mockResolvedValue(undefined),
    getUserToken: jest.fn(async (userId) => mockTokenStore.get(userId) || null),
    storeUserToken: jest.fn(async (userId, token, timestamp, nonce) => {
        mockTokenStore.set(userId, { userId, token, timestamp, nonce });
    })
}));

const { generateUserToken } = require('../../src/utils/auth');
const userService = require('../../src/services/user-service');
const submissionsRouter = require('../../src/routes/submissions');

const app = express();
app.use(express.json());
app.use('/api', submissionsRouter);

describe('POST /api/track/skip', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockTokenStore.clear();
    });

    it('accepts a token issued by the generate-token flow (stored timestamp/nonce)', async () => {
        const userId = 'user-track-1';
        const { token, timestamp, nonce } = generateUserToken(userId);
        await userService.storeUserToken(userId, token, timestamp, nonce);

        const res = await request(app)
            .post('/api/track/skip')
            .send({ userId, token, duration: 42 });

        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
        expect(userService.incrementSavedTime).toHaveBeenCalledWith(userId, 42);
    });

    it('rejects a token that does not match the stored record', async () => {
        const userId = 'user-track-2';
        const { token, timestamp, nonce } = generateUserToken(userId);
        await userService.storeUserToken(userId, token, timestamp, nonce);

        const res = await request(app)
            .post('/api/track/skip')
            .send({ userId, token: 'deadbeef'.repeat(8), duration: 10 });

        expect(res.statusCode).toBe(401);
        expect(userService.incrementSavedTime).not.toHaveBeenCalled();
    });

    it('rejects when no token was ever issued for the user', async () => {
        const res = await request(app)
            .post('/api/track/skip')
            .send({ userId: 'ghost-user', token: 'whatever', duration: 10 });

        expect(res.statusCode).toBe(401);
    });

    it('still requires userId, token and duration', async () => {
        const res = await request(app)
            .post('/api/track/skip')
            .send({ userId: 'user-track-3' });

        expect(res.statusCode).toBe(400);
    });
});
