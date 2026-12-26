// Read rate limit split (Dec 23, 2026, Eigeplackter report): keyed
// reads used to share the anonymous 300/15min budget, so a personal
// API key bought nothing and a media server's initial library scan
// stalled after ~300 episodes. Keyed reads now carry a 3000/15min
// per-key budget; anonymous reads stay at 300/15min per IP. These
// tests pin the advertised limit each identity actually gets.

const express = require('express');
const request = require('supertest');

jest.mock('../../src/services/apiKey', () => ({
    validateApiKey: jest.fn(),
    trackUsage: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('../../src/services/skip-service', () => ({
    getSegments: jest.fn().mockResolvedValue([
        { videoId: 'tt0000001', start: 0, end: 92.5, label: 'Intro', votes: 3, verified: false }
    ]),
    addSkipSegment: jest.fn().mockResolvedValue({ videoId: 'tt0000001', start: 0, end: 10 }),
    getSegmentCount: jest.fn().mockResolvedValue(42)
}));

const apiKeyService = require('../../src/services/apiKey');
const skipService = require('../../src/services/skip-service');
skipService.getSegmentsWithFallback = jest.fn((...a) => skipService.getSegments(...a));
const v1Router = require('../../src/routes/v1');

const app = express();
app.use(express.json());
app.use('/api/v1', v1Router);

beforeEach(() => {
    jest.clearAllMocks();
    process.env.PUBLIC_READ_ENABLED = 'true';
    apiKeyService.validateApiKey.mockImplementation(async (key) => {
        if (key === 'read-key') return { _id: 'key-read-rl', userId: 'u1', permissions: ['read:segments', 'read:stats'] };
        return null;
    });
});

afterEach(() => {
    delete process.env.PUBLIC_READ_ENABLED;
});

describe('read rate limit budgets', () => {
    it('anonymous reads advertise the public 300/15min budget', async () => {
        const res = await request(app).get('/api/v1/segments/tt0000001');
        expect(res.statusCode).toBe(200);
        expect(res.headers['ratelimit-limit']).toBe('300');
    });

    it('keyed reads advertise the keyed 3000/15min budget', async () => {
        const res = await request(app)
            .get('/api/v1/segments/tt0000001')
            .set('x-api-key', 'read-key');
        expect(res.statusCode).toBe(200);
        expect(res.headers['ratelimit-limit']).toBe('3000');
    });

    it('keyed SponsorBlock reads use the keyed budget too', async () => {
        const res = await request(app)
            .get('/api/v1/skipSegments?videoID=tt0000001')
            .set('x-api-key', 'read-key');
        expect(res.statusCode).toBe(200);
        expect(res.headers['ratelimit-limit']).toBe('3000');
    });

    it('anonymous SponsorBlock reads stay on the public budget', async () => {
        const res = await request(app).get('/api/v1/skipSegments?videoID=tt0000001');
        expect(res.statusCode).toBe(200);
        expect(res.headers['ratelimit-limit']).toBe('300');
    });

    // Dec 26, 2026: keyless Jellyfin reads dispatch to their own
    // 2000/15min budget. The response headers cannot show this (the
    // daily anon cap runs later in the chain and overwrites them), so
    // prove it behaviorally: burn the shared 127.0.0.1 public budget
    // down to a 429, then a Jellyfin UA request must still succeed.
    it('Jellyfin reads keep working after the public budget is exhausted', async () => {
        let okCount = 0;
        let blocked = null;
        for (let i = 0; i < 400 && !blocked; i++) {
            const res = await request(app).get('/api/v1/segments/tt0000001');
            if (res.statusCode === 429) blocked = res;
            else okCount++;
        }
        expect(blocked).not.toBeNull();
        expect(okCount).toBeLessThanOrEqual(300);

        const jelly = await request(app)
            .get('/api/v1/segments/tt0000001')
            .set('user-agent', 'Jellyfin/10.10.0');
        expect(jelly.statusCode).toBe(200);
    }, 60000);
});
