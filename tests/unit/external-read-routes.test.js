// Route-level coverage for arm109: TMDB/TVDB ID reads on the v1
// segment endpoints (prefixed forms, query parameter forms,
// SponsorBlock parity), and the confirmed-none absence flow
// (submit on both doors, moderation lifecycle, the absence read
// route).
//
// The ID map services run for real on top of mocked map
// repositories; the segment service is mocked with canned
// segments keyed by IMDb episode ID, so a correct translation is
// visible as the exact ID the segment service receives. Absence
// assertions run for real on an in-memory absence repository.

const express = require('express');
const request = require('supertest');

jest.mock('../../src/middleware/apiAuth', () => ({
    apiKeyAuth: (req, res, next) => next(),
    publicReadAuth: (req, res, next) => next(),
    createRateLimiter: () => (req, res, next) => next(),
    requirePermission: () => (req, res, next) => next()
}));

const SEGMENTS = {
    'tt0903747:1:1': [{ videoId: 'tt0903747:1:1', start: 0, end: 92, label: 'Intro', votes: 3, verified: true, createdAt: '2026-12-01T00:00:00.000Z' }],
    'tt0903747:2:5': [{ videoId: 'tt0903747:2:5', start: 10, end: 60, label: 'Recap', votes: 1, verified: false, createdAt: '2026-12-01T00:00:00.000Z' }],
    'tt12343534:2:1': [{ videoId: 'tt12343534:2:1', start: 1400, end: 1470, label: 'Outro', votes: 2, verified: false, createdAt: '2026-12-01T00:00:00.000Z' }]
};

jest.mock('../../src/services/skip-service', () => ({
    getSegmentsWithFallback: jest.fn(async (id) => SEGMENTS[id] || []),
    getSegments: jest.fn(async () => []),
    getShowSegmentSummary: jest.fn(async () => null),
    getShowSegmentRows: jest.fn(async () => []),
    buildShowSegmentSummary: jest.fn(async () => null)
}));

jest.mock('../../src/services/user-service', () => ({ updateUserStats: jest.fn(async () => { }) }));
jest.mock('../../src/services/catalog', () => ({ getShowMetaByImdbId: jest.fn(async () => null) }));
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

jest.mock('../../src/repositories/external-id-map.repository', () => {
    const docs = [
        { provider: 'tmdb', externalId: 1396, kind: 'show', mediaType: 'tv', imdbId: 'tt0903747', type: 'TV' },
        { provider: 'tvdb', externalId: 81189, kind: 'show', mediaType: 'tv', imdbId: 'tt0903747', type: 'TV' },
        { provider: 'tmdb', externalId: 95479, kind: 'season', providerSeason: 2, imdbId: 'tt12343534', imdbSeason: 2, type: 'TV' }
    ];
    return {
        findSeason: jest.fn(async (p, id, s) => docs.find(d => d.provider === p && d.externalId === id && d.kind === 'season' && d.providerSeason === s) || null),
        findShows: jest.fn(async (p, id) => docs.filter(d => d.provider === p && d.externalId === id && d.kind === 'show')),
        findSeasons: jest.fn(async (p, id) => docs.filter(d => d.provider === p && d.externalId === id && d.kind === 'season')),
        getMeta: jest.fn(async () => ({ refreshedAt: new Date() })),
        countEntries: jest.fn(async () => docs.length),
        replaceEntries: jest.fn(async () => { })
    };
});

// In-memory absence store behind the real absence service.
const absenceStore = [];
jest.mock('../../src/repositories/absence.repository', () => ({
    insert: jest.fn(async (doc) => {
        const stored = { ...doc, _id: `id${absenceStore.length + 1}` };
        absenceStore.push(stored);
        return stored;
    }),
    findById: jest.fn(async (id) => absenceStore.find(d => String(d._id) === String(id)) || null),
    findActive: jest.fn(async (fullId, label) =>
        absenceStore.find(d => d.fullId === fullId && d.label === label && ['pending', 'approved'].includes(d.status)) || null),
    findPending: jest.fn(async () => absenceStore.filter(d => d.status === 'pending')),
    findApproved: jest.fn(async (fullId) => absenceStore.filter(d => d.fullId === fullId && d.status === 'approved')),
    findApprovedForShow: jest.fn(async (imdbId) =>
        absenceStore.filter(d => d.status === 'approved' && d.fullId.startsWith(`${imdbId}:`))),
    findResolved: jest.fn(async () => absenceStore.filter(d => ['approved', 'rejected', 'superseded'].includes(d.status))),
    updateStatus: jest.fn(async (id, patch) => {
        const doc = absenceStore.find(d => String(d._id) === String(id));
        if (doc) Object.assign(doc, patch);
        return doc || null;
    }),
    supersede: jest.fn(async (fullId, label) => {
        let n = 0;
        for (const d of absenceStore) {
            if (d.fullId === fullId && d.label === label && ['pending', 'approved'].includes(d.status)) { d.status = 'superseded'; n++; }
        }
        return n;
    }),
    supersedeSeries: jest.fn(async () => 0)
}));
jest.mock('../../src/repositories/skip.repository', () => ({
    findByFullId: jest.fn(async () => null)
}));
jest.mock('axios');

const skipService = require('../../src/services/skip-service');
const absenceService = require('../../src/services/absence-assertions');
const v1Router = require('../../src/routes/v1');

const app = express();
app.use(express.json());
app.use('/api/v1', v1Router);

beforeEach(() => {
    jest.clearAllMocks();
    absenceStore.length = 0;
    skipService.getSegmentsWithFallback.mockImplementation(async (id) => SEGMENTS[id] || []);
});

describe('GET /api/v1/segments/:videoId with provider IDs', () => {
    it('answers a TMDB ID exactly like the IMDb ID it maps to', async () => {
        const viaImdb = await request(app).get('/api/v1/segments/tt0903747:1:1');
        const viaTmdb = await request(app).get('/api/v1/segments/tmdb:1396:1:1');
        expect(viaTmdb.statusCode).toBe(200);
        expect(viaTmdb.body).toEqual(viaImdb.body);
        expect(skipService.getSegmentsWithFallback).toHaveBeenCalledWith('tt0903747:1:1', expect.anything());
    });

    it('answers a TVDB ID with the season and episode kept', async () => {
        const res = await request(app).get('/api/v1/segments/tvdb:81189:2:5');
        expect(res.statusCode).toBe(200);
        expect(res.body).toHaveLength(1);
        expect(skipService.getSegmentsWithFallback).toHaveBeenCalledWith('tt0903747:2:5', expect.anything());
    });

    it('answers through a proven season entry', async () => {
        const res = await request(app).get('/api/v1/segments/tmdb:95479:2:1');
        expect(res.statusCode).toBe(200);
        expect(skipService.getSegmentsWithFallback).toHaveBeenCalledWith('tt12343534:2:1', expect.anything());
    });

    it('passes an unmapped provider ID through as an unknown ID', async () => {
        const res = await request(app).get('/api/v1/segments/tmdb:424242:1:1');
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual([]);
        expect(skipService.getSegmentsWithFallback).toHaveBeenCalledWith('tmdb:424242:1:1', expect.anything());
    });
});

describe('provider query forms', () => {
    it('resolves tmdb_id + season + episode on /segments', async () => {
        const res = await request(app).get('/api/v1/segments?tmdb_id=1396&season=1&episode=1');
        expect(res.statusCode).toBe(200);
        expect(skipService.getSegmentsWithFallback).toHaveBeenCalledWith('tt0903747:1:1', expect.anything());
    });

    it('resolves tvdb_id + season + episode on /segments', async () => {
        const res = await request(app).get('/api/v1/segments?tvdb_id=81189&season=2&episode=5');
        expect(res.statusCode).toBe(200);
        expect(skipService.getSegmentsWithFallback).toHaveBeenCalledWith('tt0903747:2:5', expect.anything());
    });

    it('rejects doubled or incomplete provider parameters with the existing 400 shape', async () => {
        for (const url of ['/api/v1/segments?tmdb_id=1396&tvdb_id=81189&season=1&episode=1',
            '/api/v1/segments?tmdb_id=1396&episode=1',
            '/api/v1/segments?tmdb_id=1396&mal_id=52991&season=1&episode=1']) {
            const res = await request(app).get(url);
            expect(res.statusCode).toBe(400);
            expect(res.body).toEqual({ error: 'Invalid videoId' });
        }
    });

    it('resolves the provider query form on /skipSegments with SponsorBlock parity', async () => {
        const viaImdb = await request(app).get('/api/v1/skipSegments?videoID=tt0903747:1:1');
        const viaTvdb = await request(app).get('/api/v1/skipSegments?tvdb_id=81189&season=1&episode=1');
        expect(viaTvdb.statusCode).toBe(200);
        expect(viaTvdb.body).toEqual(viaImdb.body);
    });
});

describe('absence flow end to end', () => {
    const EP = 'tt0903747:1:1';

    it('accepts an absence on the keyed door as pending and serves nothing yet', async () => {
        const res = await request(app).post('/api/v1/segments')
            .set('x-api-key', 'test-key')
            .send({ videoId: EP, absent: true, label: 'Intro' });
        expect(res.statusCode).toBe(201);
        expect(res.body).toMatchObject({ status: 'pending', absence: { videoId: EP, label: 'Intro' } });
        expect(absenceStore).toHaveLength(1);
        expect(absenceStore[0].status).toBe('pending');

        const flags = await request(app).get(`/api/v1/segments/${EP}/absence`);
        expect(flags.statusCode).toBe(200);
        expect(flags.body.absent).toEqual({ Intro: false, Recap: false, Credits: false });
    });

    it('serves the flag after moderator approval', async () => {
        await request(app).post('/api/v1/segments')
            .set('x-api-key', 'test-key')
            .send({ videoId: EP, absent: true, label: 'Intro' });
        await absenceService.resolveAbsence(String(absenceStore[0]._id), 'approve');
        const flags = await request(app).get(`/api/v1/segments/${EP}/absence`);
        expect(flags.body.absent.Intro).toBe(true);
        // Provider-addressed absence reads resolve too.
        const viaTmdb = await request(app).get('/api/v1/segments/tmdb:1396:1:1/absence');
        expect(viaTmdb.statusCode).toBe(200);
        expect(viaTmdb.body.absent.Intro).toBe(true);
    });

    it('rejects duplicates, unsupported labels and non-episode IDs', async () => {
        await request(app).post('/api/v1/segments')
            .set('x-api-key', 'test-key')
            .send({ videoId: EP, absent: true, label: 'Intro' });
        const dup = await request(app).post('/api/v1/segments')
            .set('x-api-key', 'test-key')
            .send({ videoId: EP, absent: true, label: 'Intro' });
        expect(dup.statusCode).toBe(409);
        const badLabel = await request(app).post('/api/v1/segments')
            .set('x-api-key', 'test-key')
            .send({ videoId: EP, absent: true, label: 'Preview' });
        expect(badLabel.statusCode).toBe(400);
        const series = await request(app).post('/api/v1/segments')
            .set('x-api-key', 'test-key')
            .send({ videoId: 'tt0903747', absent: true, label: 'Intro' });
        expect(series.statusCode).toBe(400);
    });

    it('accepts an absence on the device door', async () => {
        const res = await request(app).post('/api/v1/segments')
            .set('x-device-id', 'dev_0123456789abcdef0123456789abcdef')
            .send({ videoId: EP, absent: true, label: 'Recap' });
        expect(res.statusCode).toBe(201);
        expect(absenceStore[0]).toMatchObject({ label: 'Recap', source: 'device' });
    });

    it('answers 400 for absence flags on a series ID', async () => {
        const res = await request(app).get('/api/v1/segments/tt0903747/absence');
        expect(res.statusCode).toBe(400);
    });
});
