process.env.TOKEN_SECRET = 'test-secret-for-submit';

const express = require('express');
const request = require('supertest');

// Tests for POST /api/submit: plain-language validation errors, and the
// duplicate contract — a segment the service rejects as a duplicate
// (addSkipSegment returns null after times were validated) must come back
// as duplicate:true and must NOT increment the contributor's stats.

jest.mock('../../src/middleware/debridAuth', () => ({
    requireDebridAuth: (req, res, next) => {
        req.userId = 'test-user-id-123456';
        next();
    },
    sessionOrDebridAuth: (req, res, next) => {
        req.userId = 'test-user-id-123456';
        next();
    }
}));

jest.mock('../../src/services/skip-service', () => ({
    reportSegment: jest.fn(),
    addSkipSegment: jest.fn()
}));

jest.mock('../../src/services/user-service', () => ({
    updateUserStats: jest.fn().mockResolvedValue(undefined),
    incrementSavedTime: jest.fn().mockResolvedValue(undefined),
    getUserToken: jest.fn().mockResolvedValue(null),
    storeUserToken: jest.fn().mockResolvedValue(undefined)
}));

const skipService = require('../../src/services/skip-service');
const userService = require('../../src/services/user-service');
const submissionsRouter = require('../../src/routes/submissions');

const app = express();
app.use(express.json());
app.use('/api', submissionsRouter);

describe('POST /api/submit', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('stores a new segment and increments stats (happy path)', async () => {
        const segment = { start: 0, end: 92.5, label: 'Intro' };
        skipService.addSkipSegment.mockResolvedValue(segment);

        const res = await request(app)
            .post('/api/submit')
            .send({ imdbID: 'tt0903747', season: 1, episode: 1, start: 0, end: 92.5, label: 'Intro' });

        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
        expect(res.body.segment).toEqual(segment);
        expect(res.body.duplicate).toBeUndefined();
        expect(skipService.addSkipSegment).toHaveBeenCalledWith(
            'tt0903747:1:1', 0, 92.5, 'Intro', 'test-user-id-123456', undefined, { sourceDuration: undefined }
        );
        expect(userService.updateUserStats).toHaveBeenCalledWith('test-user-id-123456', { segments: 1 });
    });

    it('returns duplicate:true and does not increment stats for a duplicate', async () => {
        skipService.addSkipSegment.mockResolvedValue(null);

        const res = await request(app)
            .post('/api/submit')
            .send({ imdbID: 'tt0903747', season: 1, episode: 1, start: 0, end: 92.5, label: 'Intro' });

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({ success: true, duplicate: true, segment: null });
        expect(userService.updateUserStats).not.toHaveBeenCalled();
    });

    it('rejects invalid times with a plain-language 400 and never calls the service', async () => {
        const cases = [
            { start: 50, end: 50 },   // end not after start
            { start: 60, end: 50 },   // end before start
            { start: -5, end: 50 },   // negative start
            { start: 'abc', end: 50 } // NaN start
        ];

        for (const times of cases) {
            const res = await request(app)
                .post('/api/submit')
                .send({ imdbID: 'tt0903747', ...times });

            expect(res.statusCode).toBe(400);
            expect(res.body.success).toBe(false);
            expect(res.body.error).toBe(
                "Those times don't work — the end time must be after the start time."
            );
        }
        expect(skipService.addSkipSegment).not.toHaveBeenCalled();
        expect(userService.updateUserStats).not.toHaveBeenCalled();
    });

    it('rejects missing fields with a plain-language 400', async () => {
        const res = await request(app)
            .post('/api/submit')
            .send({ start: 0 });

        expect(res.statusCode).toBe(400);
        expect(res.body.success).toBe(false);
        expect(res.body.error).toBe(
            "Something's missing — we need the show, a start time, and an end time."
        );
        expect(skipService.addSkipSegment).not.toHaveBeenCalled();
    });
});
