// Loop 4 — /api/leaderboard serves a 60s cached payload instead of
// re-running the ~4s aggregation on every request.

jest.mock('../../src/services/skip-service', () => ({}));
jest.mock('../../src/services/catalog', () => ({}));
jest.mock('../../src/services/user-service', () => ({
    getLeaderboard: jest.fn()
}));
jest.mock('../../src/services/cache-service', () => ({}));
jest.mock('../../src/middleware/debridAuth', () => ({
    requireDebridAuth: (req, res, next) => next(),
    sessionOrDebridAuth: (req, res, next) => next(),
    verifyDebridKey: jest.fn().mockResolvedValue(true),
    DEBRID_PROVIDERS: {}
}));
jest.mock('axios');

const express = require('express');
const request = require('supertest');
const userService = require('../../src/services/user-service');

const app = express();
app.use('/api', require('../../src/routes/stats'));

describe('Loop 4 — leaderboard cache', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        userService.getLeaderboard.mockResolvedValue([
            { userId: 'abcdefgh12345678', segments: 3, votes: 9, savedTime: 120 }
        ]);
    });

    it('computes once and serves the second request from cache', async () => {
        const first = await request(app).get('/api/leaderboard');
        expect(first.status).toBe(200);
        expect(first.body.users[0].userId).toBe('abcdefgh...');
        const second = await request(app).get('/api/leaderboard');
        expect(second.status).toBe(200);
        expect(second.body).toEqual(first.body);
        expect(userService.getLeaderboard).toHaveBeenCalledTimes(1);
    });
});
