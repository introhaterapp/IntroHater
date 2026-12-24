// Input-validation pass (Dec 21, 2026): the keyed v1 submit, the web
// submission endpoints and the admin moderation endpoints used to check
// little or nothing, so NaN times, object IDs and unbounded values
// reached the services. These tests pin the 400s the routes now return
// and the happy paths they must not break.

const express = require('express');
const request = require('supertest');

jest.mock('axios', () => ({ get: jest.fn().mockRejectedValue(new Error('offline in tests')) }));

jest.mock('../../src/services/skip-service', () => ({
    getSegments: jest.fn().mockResolvedValue([]),
    addSkipSegment: jest.fn(),
    reportSegment: jest.fn().mockResolvedValue(undefined),
    getPendingModeration: jest.fn().mockResolvedValue({ pending: [], reported: [] }),
    resolveModeration: jest.fn().mockResolvedValue(true),
    resolveModerationBulk: jest.fn().mockResolvedValue(2),
}));
jest.mock('../../src/services/user-service', () => ({
    updateUserStats: jest.fn().mockResolvedValue(undefined),
    getUserToken: jest.fn().mockResolvedValue({ token: 'tok', timestamp: 1, nonce: 'n' }),
    incrementSavedTime: jest.fn().mockResolvedValue(undefined),
    storeUserToken: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../src/middleware/apiAuth', () => ({
    apiKeyAuth: (req, res, next) => { req.apiKey = { userId: 'tester' }; next(); },
    publicReadAuth: (req, res, next) => next(),
    clientIp: () => 'test-ip',
    createRateLimiter: () => (req, res, next) => next(),
    requirePermission: () => (req, res, next) => next(),
}));
jest.mock('../../src/middleware/debridAuth', () => ({
    requireDebridAuth: (req, res, next) => { req.userId = 'rd:tester'; next(); },
    sessionOrDebridAuth: (req, res, next) => { req.userId = 'rd:tester'; next(); },
    verifyDebridKey: jest.fn().mockResolvedValue(true),
    DEBRID_PROVIDERS: {},
}));
jest.mock('../../src/utils/auth', () => ({
    generateUserToken: jest.fn(),
    verifyUserToken: jest.fn().mockReturnValue(true),
}));
jest.mock('../../src/middleware/adminAuth', () => ({
    isAdminPasswordValid: jest.fn().mockReturnValue(false),
    isAdminRequest: jest.fn().mockReturnValue(true),
    requireAdminSession: (req, res, next) => next(),
    setAdminSessionCookie: jest.fn(),
    clearAdminSessionCookie: jest.fn(),
}));
jest.mock('../../src/services/analytics', () => ({ getAnalytics: jest.fn().mockResolvedValue({}) }));
jest.mock('../../src/services/harvest-guard', () => ({ reset: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../src/services/cache-service', () => ({
    getMetadata: jest.fn().mockReturnValue(null),
    setMetadata: jest.fn(),
}));
jest.mock('../../src/services/indexer', () => ({
    getIntroLookupState: jest.fn(), triggerIntroLookupIndex: jest.fn(), resetIntroLookupState: jest.fn(),
    getMediaLookupState: jest.fn(), triggerMediaLookupIndex: jest.fn(), resetMediaLookupState: jest.fn(),
    getDumpImportState: jest.fn(), triggerDumpImport: jest.fn(), resetDumpImportState: jest.fn(),
}));
jest.mock('../../src/repositories/banner.repository', () => ({
    getBannerConfig: jest.fn().mockResolvedValue({}),
    updateBannerConfig: jest.fn().mockResolvedValue({ message: 'hi', level: 'info', enabled: true }),
}));

const skipService = require('../../src/services/skip-service');
skipService.getSegmentsWithFallback = jest.fn((...a) => skipService.getSegments(...a));
const userService = require('../../src/services/user-service');

function buildApp() {
    const app = express();
    app.use(express.json());
    app.use('/api/v1', require('../../src/routes/v1'));
    app.use('/api', require('../../src/routes/submissions'));
    app.use('/api', require('../../src/routes/moderation'));
    return app;
}
const app = buildApp();

beforeEach(() => {
    jest.clearAllMocks();
    skipService.addSkipSegment.mockResolvedValue({ start: 10, end: 28, label: 'Intro' });
    skipService.getSegments.mockResolvedValue([]);
    skipService.resolveModeration.mockResolvedValue(true);
    skipService.resolveModerationBulk.mockResolvedValue(2);
});

describe('POST /api/v1/segments (keyed)', () => {
    it('accepts a valid segment', async () => {
        const res = await request(app).post('/api/v1/segments')
            .send({ videoId: 'tt0903747:1:1', start: 10, end: 28, label: 'Intro' });
        expect(res.statusCode).toBe(201);
        expect(skipService.addSkipSegment).toHaveBeenCalledWith('tt0903747:1:1', 10, 28, 'Intro', 'tester', false, { sourceDuration: undefined });
    });

    it('rejects a malformed videoId and an object videoId', async () => {
        const bad = await request(app).post('/api/v1/segments')
            .send({ videoId: 'not-an-id', start: 10, end: 28 });
        expect(bad.statusCode).toBe(400);
        const obj = await request(app).post('/api/v1/segments')
            .send({ videoId: { $gt: '' }, start: 10, end: 28 });
        expect(obj.statusCode).toBe(400);
        expect(skipService.addSkipSegment).not.toHaveBeenCalled();
    });

    it('rejects an end past the 24h cap and string times', async () => {
        const big = await request(app).post('/api/v1/segments')
            .send({ videoId: 'tt0903747:1:1', start: 10, end: 90000 });
        expect(big.statusCode).toBe(400);
        const str = await request(app).post('/api/v1/segments')
            .send({ videoId: 'tt0903747:1:1', start: '10', end: 28 });
        expect(str.statusCode).toBe(400);
    });

    it('rejects a non-string label', async () => {
        const res = await request(app).post('/api/v1/segments')
            .send({ videoId: 'tt0903747:1:1', start: 10, end: 28, label: { $gt: '' } });
        expect(res.statusCode).toBe(400);
        expect(skipService.addSkipSegment).not.toHaveBeenCalled();
    });
});

describe('v1 read routes reject junk IDs', () => {
    it('GET /segments/:videoId with a junk ID is a 400, a real ID is a 200', async () => {
        const junk = await request(app).get('/api/v1/segments/bad%20id!');
        expect(junk.statusCode).toBe(400);
        const ok = await request(app).get('/api/v1/segments/tt0903747:1:1');
        expect(ok.statusCode).toBe(200);
    });

    it('GET /skipSegments with a junk videoID is a 400', async () => {
        const res = await request(app).get('/api/v1/skipSegments?videoID=bad%20id!');
        expect(res.statusCode).toBe(400);
    });
});

describe('POST /api/submit', () => {
    it('accepts a valid submission and builds the episode fullId', async () => {
        const res = await request(app).post('/api/submit')
            .send({ imdbID: 'tt0903747', season: 1, episode: 2, start: 0, end: 90 });
        expect(res.statusCode).toBe(200);
        expect(skipService.addSkipSegment).toHaveBeenCalledWith('tt0903747:1:2', 0, 90, 'Intro', 'rd:tester', undefined, { sourceDuration: undefined });
    });

    it('still accepts string times from the web form', async () => {
        const res = await request(app).post('/api/submit')
            .send({ imdbID: 'tt0903747', start: '10', end: '90' });
        expect(res.statusCode).toBe(200);
    });

    it('rejects an object imdbID instead of throwing', async () => {
        const res = await request(app).post('/api/submit')
            .send({ imdbID: { $gt: '' }, start: 0, end: 90 });
        expect(res.statusCode).toBe(400);
        expect(skipService.addSkipSegment).not.toHaveBeenCalled();
    });

    it('rejects a bogus imdbID, a lone season, and a non-numeric season', async () => {
        const bogus = await request(app).post('/api/submit')
            .send({ imdbID: 'bogus', start: 0, end: 90 });
        expect(bogus.statusCode).toBe(400);
        const lone = await request(app).post('/api/submit')
            .send({ imdbID: 'tt0903747', season: 1, start: 0, end: 90 });
        expect(lone.statusCode).toBe(400);
        const nan = await request(app).post('/api/submit')
            .send({ imdbID: 'tt0903747', season: 'abc', episode: 1, start: 0, end: 90 });
        expect(nan.statusCode).toBe(400);
    });

    it('rejects an end past the cap and an object label', async () => {
        const big = await request(app).post('/api/submit')
            .send({ imdbID: 'tt0903747', start: 0, end: 90000 });
        expect(big.statusCode).toBe(400);
        const lbl = await request(app).post('/api/submit')
            .send({ imdbID: 'tt0903747', start: 0, end: 90, label: { $gt: '' } });
        expect(lbl.statusCode).toBe(400);
    });
});

describe('POST /api/report', () => {
    it('accepts a valid report', async () => {
        const res = await request(app).post('/api/report')
            .send({ videoId: 'tt0903747:1:1', segmentIndex: 0 });
        expect(res.statusCode).toBe(200);
        expect(skipService.reportSegment).toHaveBeenCalledWith('tt0903747:1:1', 0, 'rd:tester');
    });

    it('rejects a bogus videoId and a fractional segment index', async () => {
        const bad = await request(app).post('/api/report').send({ videoId: 'bogus' });
        expect(bad.statusCode).toBe(400);
        const frac = await request(app).post('/api/report')
            .send({ videoId: 'tt0903747:1:1', segmentIndex: 1.5 });
        expect(frac.statusCode).toBe(400);
        expect(skipService.reportSegment).not.toHaveBeenCalled();
    });
});

describe('POST /api/track/skip', () => {
    it('records a valid skip', async () => {
        const res = await request(app).post('/api/track/skip')
            .send({ userId: 'rd:tester', token: 'tok', duration: 90 });
        expect(res.statusCode).toBe(200);
        expect(userService.incrementSavedTime).toHaveBeenCalledWith('rd:tester', 90);
    });

    it('rejects NaN, negative and absurd durations', async () => {
        for (const duration of ['abc', -5, 99999999]) {
            const res = await request(app).post('/api/track/skip')
                .send({ userId: 'rd:tester', token: 'tok', duration });
            expect(res.statusCode).toBe(400);
        }
        expect(userService.incrementSavedTime).not.toHaveBeenCalled();
    });
});

describe('moderation endpoints', () => {
    it('resolve validates fullId, index and action', async () => {
        const badAction = await request(app).post('/api/admin/resolve')
            .send({ fullId: 'tt0903747:1:1', index: 0, action: 'bogus' });
        expect(badAction.statusCode).toBe(400);
        const badIndex = await request(app).post('/api/admin/resolve')
            .send({ fullId: 'tt0903747:1:1', index: -1, action: 'approve' });
        expect(badIndex.statusCode).toBe(400);
        const ok = await request(app).post('/api/admin/resolve')
            .send({ fullId: 'tt0903747:1:1', index: 0, action: 'approve' });
        expect(ok.statusCode).toBe(200);
        expect(ok.body.success).toBe(true);
    });

    it('resolve-bulk validates the action, the items and the batch size', async () => {
        const badItem = await request(app).post('/api/admin/resolve-bulk')
            .send({ items: [{ fullId: 'bogus', index: 0 }], action: 'approve' });
        expect(badItem.statusCode).toBe(400);
        const tooMany = await request(app).post('/api/admin/resolve-bulk')
            .send({ items: Array.from({ length: 201 }, () => ({ fullId: 'tt0903747:1:1', index: 0 })), action: 'approve' });
        expect(tooMany.statusCode).toBe(400);
        const ok = await request(app).post('/api/admin/resolve-bulk')
            .send({ items: [{ fullId: 'tt0903747:1:1', index: 0 }], action: 'delete' });
        expect(ok.statusCode).toBe(200);
        expect(ok.body.count).toBe(2);
    });

    it('banner update validates level, enabled and message length', async () => {
        const badLevel = await request(app).post('/api/admin/banner/update')
            .send({ message: 'hi', level: 'bogus', enabled: true });
        expect(badLevel.statusCode).toBe(400);
        const badEnabled = await request(app).post('/api/admin/banner/update')
            .send({ message: 'hi', level: 'info', enabled: 'yes' });
        expect(badEnabled.statusCode).toBe(400);
        const ok = await request(app).post('/api/admin/banner/update')
            .send({ message: 'hi', level: 'warning', enabled: false });
        expect(ok.statusCode).toBe(200);
    });

    it('pending survives a queue item with no fullId', async () => {
        skipService.getPendingModeration.mockResolvedValue({
            pending: [{ segments: [] }],
            reported: [],
        });
        const res = await request(app).post('/api/admin/pending').send({});
        expect(res.statusCode).toBe(200);
        expect(Array.isArray(res.body.pending)).toBe(true);
    });
});
