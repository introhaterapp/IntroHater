// Loop 4 — /api/leaderboard serves a cached payload instead of
// re-running the multi-second contributor aggregation on every
// request. arm108: the rows come from getContributorBoard (segment
// store attribution), the payload carries the account display name
// when one is known, and Time Saved is gone (it could not be
// computed honestly per contributor; see src/routes/stats.js).

jest.mock('../../src/services/skip-service', () => ({}));
jest.mock('../../src/services/catalog', () => ({}));
jest.mock('../../src/services/user-service', () => ({
    getContributorBoard: jest.fn(),
    formatContributorId: jest.fn((id) => String(id).slice(0, 8) + '...'),
    pseudonymFor: jest.fn((id) => 'Pseudonym' + String(id).length)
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
        userService.getContributorBoard.mockResolvedValue([
            { userId: 'abcdefgh12345678', segments: 3, votes: 9, name: 'devfox' }
        ]);
    });

    it('computes once and serves the second request from cache', async () => {
        const first = await request(app).get('/api/leaderboard');
        expect(first.status).toBe(200);
        expect(first.body.users[0].userId).toBe('abcdefgh...');
        expect(first.body.users[0].name).toBe('devfox');
        expect(first.body.users[0]).not.toHaveProperty('savedTime');
        const second = await request(app).get('/api/leaderboard');
        expect(second.status).toBe(200);
        expect(second.body.users).toEqual(first.body.users);
        expect(userService.getContributorBoard).toHaveBeenCalledTimes(1);
    });
});
