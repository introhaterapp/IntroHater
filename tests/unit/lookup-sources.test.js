// Source notation on lookup events (internal only): the events
// recorded for the v1 read routes carry the distinct source tags of
// the segments served, while the PUBLIC responses stay exactly as
// they were — no source field anywhere. Stored segment sources that
// are contributor identities must never reach the events collection;
// they bucket to 'community'.

process.env.TOKEN_SECRET = '<MASKED_SECRET_001>';

const express = require('express');
const request = require('supertest');

const mockEventsCollection = {
    insertMany: jest.fn(async () => ({})),
    createIndex: jest.fn(async () => ({})),
    find: jest.fn(() => ({ toArray: async () => [] })),
    updateOne: jest.fn(async () => ({}))
};
jest.mock('../../src/services/mongodb', () => ({
    getCollection: jest.fn(async (name) => (name === 'events' ? mockEventsCollection : null))
}));
jest.mock('../../src/services/skip-service', () => ({
    getSegments: jest.fn(),
    // The v1 read routes call getSegmentsWithFallback (fallback-on-read,
    // deploy39); it delegates to the getSegments mock so each test's
    // mockResolvedValue on getSegments drives both entry points.
    getSegmentsWithFallback: jest.fn((...args) => require('../../src/services/skip-service').getSegments(...args)),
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

// The events service only records sources that appear in the source
// taxonomy (src/config/upstream); the suite's fixture sources must be
// in it, the same repair the events suite got.
jest.mock('../../src/config/upstream', () => {
    const actual = jest.requireActual('../../src/config/upstream');
    return {
        ...actual,
        SOURCE_TAXONOMY: [...actual.SOURCE_TAXONOMY, 'external-source', 'external-source-d']
    };
});

const skipService = require('../../src/services/skip-service');
const events = require('../../src/services/events');
const v1Router = require('../../src/routes/v1');

const app = express();
app.use(express.json());
app.use('/api/v1', v1Router);

async function capturedEvents() {
    await events.flush();
    const docs = [];
    for (const call of mockEventsCollection.insertMany.mock.calls) docs.push(...call[0]);
    return docs;
}

beforeEach(async () => {
    await events.flush();
    jest.clearAllMocks();
});

const MULTI_SOURCE_SEGMENTS = [
    { videoId: 'tt0903747:1:1', start: 0, end: 92, label: 'Intro', votes: 3, verified: true, source: 'external-source', contributors: ['external-source'], createdAt: '2026-01-01T00:00:00.000Z' },
    { videoId: 'tt0903747:1:1', start: 2500, end: 2580, label: 'Credits', votes: 1, verified: true, source: 'external-source-d', contributors: ['external-source-d'], createdAt: '2026-01-01T00:00:00.000Z' },
    { videoId: 'tt0903747:1:1', start: 600, end: 640, label: 'Recap', votes: 2, verified: false, source: 'external-source', contributors: ['external-source'], createdAt: '2026-01-01T00:00:00.000Z' }
];

describe('GET /api/v1/segments/:videoId source notation', () => {
    it('records the distinct sources on the lookup event and keeps them out of the response', async () => {
        skipService.getSegments.mockResolvedValue(MULTI_SOURCE_SEGMENTS);
        const res = await request(app).get('/api/v1/segments/tt0903747:1:1');
        expect(res.statusCode).toBe(200);
        expect(res.body).toHaveLength(3);
        // The public payload is unchanged: no source, no contributors.
        for (const seg of res.body) {
            expect(seg).not.toHaveProperty('source');
            expect(seg).not.toHaveProperty('contributors');
        }
        expect(JSON.stringify(res.body)).not.toContain('external-source');
        expect(JSON.stringify(res.body)).not.toContain('external-source-d');

        const docs = await capturedEvents();
        const lookups = docs.filter(d => d.type === 'lookup');
        expect(lookups).toHaveLength(1);
        expect(lookups[0]).toMatchObject({ videoId: 'tt0903747:1:1', hit: true, endpoint: '/api/v1/segments' });
        expect(lookups[0].sources).toEqual(['external-source', 'external-source-d']);
    });

    it('buckets a contributor-identity source to community on the event', async () => {
        skipService.getSegments.mockResolvedValue([
            { videoId: 'tt0903747:1:1', start: 0, end: 92, label: 'Intro', votes: 1, verified: false, source: 'rd:some-user', contributors: ['rd:some-user'] }
        ]);
        const res = await request(app).get('/api/v1/segments/tt0903747:1:1');
        expect(res.statusCode).toBe(200);
        expect(JSON.stringify(res.body)).not.toContain('rd:some-user');

        const lookups = (await capturedEvents()).filter(d => d.type === 'lookup');
        expect(lookups).toHaveLength(1);
        expect(lookups[0].sources).toEqual(['community']);
        expect(JSON.stringify(lookups[0])).not.toContain('rd:some-user');
    });

    it('records a miss with no sources field', async () => {
        skipService.getSegments.mockResolvedValue([]);
        const res = await request(app).get('/api/v1/segments/tt9999999:9:9');
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual([]);

        const lookups = (await capturedEvents()).filter(d => d.type === 'lookup');
        expect(lookups).toHaveLength(1);
        expect(lookups[0].hit).toBe(false);
        expect(lookups[0].sources).toBeUndefined();
    });
});

describe('GET /api/v1/skipSegments source notation', () => {
    it('records sources on the event; the SponsorBlock response carries no source data', async () => {
        skipService.getSegments.mockResolvedValue(MULTI_SOURCE_SEGMENTS);
        const res = await request(app).get('/api/v1/skipSegments').query({ videoID: 'tt0903747:1:1' });
        expect(res.statusCode).toBe(200);
        expect(res.body).toHaveLength(3);
        expect(JSON.stringify(res.body)).not.toContain('external-source');
        expect(JSON.stringify(res.body)).not.toContain('source');

        const lookups = (await capturedEvents()).filter(d => d.type === 'lookup');
        expect(lookups).toHaveLength(1);
        expect(lookups[0]).toMatchObject({ hit: true, endpoint: '/api/v1/skipSegments' });
        expect(lookups[0].sources).toEqual(['external-source', 'external-source-d']);
    });
});
