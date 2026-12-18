process.env.TOKEN_SECRET = 'test-secret-for-generate-token';

const express = require('express');
const request = require('supertest');

// Regression tests for the POST /api/generate-token auth gate: the old check
// compared the x-api-key header against process.env.API_KEY even when the
// env var was unset (undefined !== undefined is false), so requests with no
// credential at all minted tokens for arbitrary userIds. The gate must fail
// closed, and the RD path must bind the token to the RD account identity.

jest.mock('../../src/middleware/debridAuth', () => ({
    requireDebridAuth: (req, res, next) => next(),
    sessionOrDebridAuth: (req, res, next) => next(),
    verifyDebridKey: jest.fn(async () => false),
    DEBRID_PROVIDERS: {
        realdebrid: { name: 'Real-Debrid' },
        torbox: { name: 'TorBox' },
        premiumize: { name: 'Premiumize' },
        alldebrid: { name: 'AllDebrid' }
    }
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

jest.mock('axios');
const axios = require('axios');

const submissionsRouter = require('../../src/routes/submissions');
const userService = require('../../src/services/user-service');

const app = express();
app.use(express.json());
app.use('/api', submissionsRouter);

describe('POST /api/generate-token auth gate', () => {
    const savedKey = process.env.API_KEY;
    beforeEach(() => {
        jest.clearAllMocks();
        mockTokenStore.clear();
        delete process.env.API_KEY;
    });
    afterAll(() => {
        if (savedKey === undefined) delete process.env.API_KEY;
        else process.env.API_KEY = savedKey;
    });

    it('rejects a request with no credential when API_KEY is unset', async () => {
        const res = await request(app)
            .post('/api/generate-token')
            .send({ userId: 'victim' });
        expect(res.statusCode).toBe(401);
        expect(userService.storeUserToken).not.toHaveBeenCalled();
    });

    it('rejects a wrong server API key', async () => {
        process.env.API_KEY = 'the-real-server-key';
        const res = await request(app)
            .post('/api/generate-token')
            .set('x-api-key', 'wrong-key')
            .send({ userId: 'victim' });
        expect(res.statusCode).toBe(401);
        expect(userService.storeUserToken).not.toHaveBeenCalled();
    });

    it('accepts the server API key and binds the body userId', async () => {
        process.env.API_KEY = 'the-real-server-key';
        const res = await request(app)
            .post('/api/generate-token')
            .set('x-api-key', 'the-real-server-key')
            .send({ userId: 'server-user' });
        expect(res.statusCode).toBe(200);
        expect(res.body.userId).toBe('server-user');
        expect(mockTokenStore.has('server-user')).toBe(true);
    });

    it('binds the token to the Real-Debrid account, ignoring the body userId', async () => {
        axios.get.mockResolvedValue({ data: { username: 'rdalice', id: 123 } });
        const res = await request(app)
            .post('/api/generate-token')
            .send({ userId: 'victim', rdKey: 'valid-rd-key' });
        expect(res.statusCode).toBe(200);
        expect(res.body.userId).toBe('rd:rdalice');
        expect(mockTokenStore.has('rd:rdalice')).toBe(true);
        expect(mockTokenStore.has('victim')).toBe(false);
    });

    it('rejects an invalid Real-Debrid key', async () => {
        axios.get.mockRejectedValue(new Error('401 from RD'));
        const res = await request(app)
            .post('/api/generate-token')
            .send({ userId: 'victim', rdKey: 'bad-key' });
        expect(res.statusCode).toBe(401);
        expect(userService.storeUserToken).not.toHaveBeenCalled();
    });

    it('accepts a TorBox key and binds the token to the keyed hash', async () => {
        const { verifyDebridKey } = require('../../src/middleware/debridAuth');
        verifyDebridKey.mockResolvedValue(true);
        const crypto = require('crypto');
        const expected = 'tb:' + crypto.createHash('sha256').update('tb-key-123').digest('hex').substring(0, 32);
        const res = await request(app)
            .post('/api/generate-token')
            .send({ userId: 'victim', provider: 'torbox', key: 'tb-key-123' });
        expect(res.statusCode).toBe(200);
        expect(res.body.userId).toBe(expected);
        expect(mockTokenStore.has(expected)).toBe(true);
        expect(mockTokenStore.has('victim')).toBe(false);
    });

    it('rejects an invalid TorBox key and an unknown provider', async () => {
        const { verifyDebridKey } = require('../../src/middleware/debridAuth');
        verifyDebridKey.mockResolvedValue(false);
        const bad = await request(app)
            .post('/api/generate-token')
            .send({ provider: 'premiumize', key: 'nope' });
        expect(bad.statusCode).toBe(401);
        const unknown = await request(app)
            .post('/api/generate-token')
            .send({ provider: 'notaprovider', key: 'x' });
        expect(unknown.statusCode).toBe(400);
        expect(userService.storeUserToken).not.toHaveBeenCalled();
    });
});
