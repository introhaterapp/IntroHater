// Self-serve write tier (arm107) — the keyed submit route.
//
// The chain runs with the REAL apiAuth middleware and the REAL
// rate limiters (only the key store, the harvest guard, and the
// segment service are mocked), so what is pinned here is the
// enforcement itself:
//   - a read-only key is rejected by requirePermission (403)
//   - a write key submits (201) and duplicates answer 409
//   - a self-serve write key is capped by the hourly and daily
//     submit limiters (429, "Too many submissions")
//   - partner pilot keys and admin keys are exempt from the tier
// The limiter budgets are shrunk through the env knobs the route
// reads at module load, and the app is rebuilt per scenario.

const express = require('express');
const request = require('supertest');

const KEYS = {
    'read-key': { _id: 'k-read', userId: 'auth0|reader', name: 'Read', permissions: ['read:segments'], isAdminKey: false },
    'write-key': { _id: 'k-write', userId: 'auth0|writer', name: 'Write', permissions: ['read:segments', 'write:segments'], isAdminKey: false },
    'pilot-key': { _id: 'k-pilot', userId: 'partner:testpilot', name: 'Pilot', permissions: ['write:segments'], isAdminKey: false },
    'admin-key': { _id: 'k-admin', userId: 'auth0|admin', name: 'Admin', permissions: ['write:segments'], isAdminKey: true }
};

jest.mock('../../src/services/apiKey', () => ({
    validateApiKey: jest.fn(async (raw) => KEYS[raw] || null),
    trackUsage: jest.fn().mockResolvedValue(),
    generateApiKey: jest.fn(),
    getKeysByUser: jest.fn().mockResolvedValue([])
}));
jest.mock('../../src/services/harvest-guard', () => ({
    isBlocked: jest.fn(() => false),
    isBlockedIp: jest.fn(() => false),
    observe: jest.fn(),
    observeIp: jest.fn()
}));
jest.mock('../../src/services/skip-service', () => ({
    addSkipSegment: jest.fn(async (videoId, start, end, label, userId) => {
        if (videoId === 'tt9999999:1:1') return null; // duplicate
        return { videoId, start, end, label, verified: false, source: userId };
    }),
    getSegmentsWithFallback: jest.fn(async () => []),
    getSegments: jest.fn(async () => []),
    getShowSegmentSummary: jest.fn(async () => null),
    getSegmentCount: jest.fn(async () => 0)
}));
jest.mock('../../src/services/user-service', () => ({
    updateUserStats: jest.fn().mockResolvedValue()
}));
jest.mock('../../src/services/catalog', () => ({}));
jest.mock('../../src/services/events', () => ({
    recordFromRequest: jest.fn(),
    clientFor: jest.fn(() => 'unknown'),
    sourcesForSegments: jest.fn(() => [])
}));
jest.mock('../../src/services/duration-observations', () => ({
    recordObservation: jest.fn(),
    getMedianDuration: jest.fn(async () => null)
}));
jest.mock('../../src/repositories/anime-id-map.repository', () => ({
    findByMalId: jest.fn(async () => null),
    findByAnilistId: jest.fn(async () => null),
    findByImdbId: jest.fn(async () => []),
    getMeta: jest.fn(async () => ({ refreshedAt: new Date() })),
    countEntries: jest.fn(async () => 0),
    replaceEntries: jest.fn(async () => { })
}));
jest.mock('axios');

function buildApp(env = {}) {
    jest.resetModules();
    delete process.env.SUBMIT_WRITE_HOURLY_LIMIT;
    delete process.env.SUBMIT_WRITE_DAILY_LIMIT;
    Object.assign(process.env, env);
    const router = require('../../src/routes/v1');
    const app = express();
    app.use(express.json());
    app.use('/api/v1', router);
    return app;
}

const submit = (app, key, videoId = 'tt1234567:1:1') => request(app)
    .post('/api/v1/segments')
    .set('x-api-key', key)
    .send({ videoId, start: 10, end: 40, label: 'Intro' });

afterAll(() => {
    delete process.env.SUBMIT_WRITE_HOURLY_LIMIT;
    delete process.env.SUBMIT_WRITE_DAILY_LIMIT;
});

describe('keyed submit — permission enforcement', () => {
    it('rejects a read-only key with 403', async () => {
        const res = await submit(buildApp(), 'read-key');
        expect(res.statusCode).toBe(403);
    });

    it('rejects a missing key with 401', async () => {
        const res = await request(buildApp()).post('/api/v1/segments')
            .send({ videoId: 'tt1234567:1:1', start: 10, end: 40 });
        expect(res.statusCode).toBe(401);
    });

    it('a write key submits (201) and a duplicate answers 409', async () => {
        const app = buildApp();
        const created = await submit(app, 'write-key');
        expect(created.statusCode).toBe(201);
        expect(created.body.segment.source).toBe('auth0|writer');
        const dup = await submit(app, 'write-key', 'tt9999999:1:1');
        expect(dup.statusCode).toBe(409);
    });
});

describe('keyed submit — the self-serve tier', () => {
    it('caps a self-serve key at the hourly budget', async () => {
        const app = buildApp({ SUBMIT_WRITE_HOURLY_LIMIT: '3' });
        for (let i = 0; i < 3; i++) {
            expect((await submit(app, 'write-key')).statusCode).toBe(201);
        }
        const capped = await submit(app, 'write-key');
        expect(capped.statusCode).toBe(429);
        expect(capped.body.error).toMatch(/Too many submissions/);
    });

    it('caps a self-serve key at the daily budget', async () => {
        const app = buildApp({ SUBMIT_WRITE_DAILY_LIMIT: '2' });
        expect((await submit(app, 'write-key')).statusCode).toBe(201);
        expect((await submit(app, 'write-key')).statusCode).toBe(201);
        const capped = await submit(app, 'write-key');
        expect(capped.statusCode).toBe(429);
        expect(capped.body.error).toMatch(/Too many submissions/);
    });

    it('partner pilot keys are exempt from the tier', async () => {
        const app = buildApp({ SUBMIT_WRITE_HOURLY_LIMIT: '2', SUBMIT_WRITE_DAILY_LIMIT: '2' });
        for (let i = 0; i < 4; i++) {
            expect((await submit(app, 'pilot-key')).statusCode).toBe(201);
        }
    });

    it('admin keys are exempt from the tier', async () => {
        const app = buildApp({ SUBMIT_WRITE_HOURLY_LIMIT: '2', SUBMIT_WRITE_DAILY_LIMIT: '2' });
        for (let i = 0; i < 4; i++) {
            expect((await submit(app, 'admin-key')).statusCode).toBe(201);
        }
    });
});
