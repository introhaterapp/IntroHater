process.env.TOKEN_SECRET = '<MASKED_SECRET_002>';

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

jest.mock('../../src/middleware/apiAuth', () => ({
    publicReadAuth: (req, res, next) => next(),
    createRateLimiter: () => (req, res, next) => next()
}));

const eventsService = require('../../src/services/events');
const eventsRouter = require('../../src/routes/events');

const app = express();
app.use(express.json());
app.use('/api/v1', eventsRouter);

async function storedDocs() {
    await eventsService.flush();
    const docs = [];
    for (const call of mockEventsCollection.insertMany.mock.calls) docs.push(...call[0]);
    return docs;
}

beforeEach(async () => {
    await eventsService.flush();
    jest.clearAllMocks();
});

describe('POST /api/v1/events', () => {
    it('accepts a play event and stores it without raw identifiers', async () => {
        const res = await request(app)
            .post('/api/v1/events')
            .set('User-Agent', 'Stremio/4.4')
            .send({ type: 'play', videoId: 'tt0903747:1:1', client: 'stremio' });
        expect(res.statusCode).toBe(202);

        const docs = await storedDocs();
        expect(docs).toHaveLength(1);
        expect(docs[0]).toMatchObject({ type: 'play', videoId: 'tt0903747:1:1', client: 'stremio', endpoint: '/api/v1/events' });
        expect(docs[0].visitor).toMatch(/^[0-9a-f]{32}$/);
        const serialized = JSON.stringify(docs[0]);
        expect(serialized).not.toContain('Stremio/4.4');
        expect(serialized).not.toContain('127.0.0.1');
    });

    it('accepts a skip event with segment detail', async () => {
        const res = await request(app)
            .post('/api/v1/events')
            .send({ type: 'skip', videoId: 'tt0903747:1:1', segmentType: 'Intro', durationSec: 92.5, client: 'extension' });
        expect(res.statusCode).toBe(202);

        const docs = await storedDocs();
        expect(docs).toHaveLength(1);
        expect(docs[0]).toMatchObject({ type: 'skip', segmentType: 'Intro', durationSec: 92.5, client: 'extension' });
    });

    it('rejects server-side event types and missing videoId', async () => {
        const badType = await request(app).post('/api/v1/events').send({ type: 'lookup', videoId: 'tt0903747' });
        expect(badType.statusCode).toBe(400);
        const noVideo = await request(app).post('/api/v1/events').send({ type: 'play' });
        expect(noVideo.statusCode).toBe(400);
        const docs = await storedDocs();
        expect(docs).toHaveLength(0);
    });

    it('still responds 202 when the event write fails', async () => {
        mockEventsCollection.insertMany.mockRejectedValueOnce(new Error('mongo down'));
        const res = await request(app)
            .post('/api/v1/events')
            .send({ type: 'play', videoId: 'tt0903747:1:1' });
        expect(res.statusCode).toBe(202);
        await expect(eventsService.flush()).resolves.toBeUndefined();
    });
});
