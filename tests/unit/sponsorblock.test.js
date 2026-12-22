const express = require('express');
const request = require('supertest');

// SponsorBlock-shaped read endpoint: GET /api/v1/skipSegments.
// Translation only — the lookup reuses skipService.getSegments (mocked
// here the same way sync-api.test.js mocks it).

const EPISODE_SEGMENTS = [
    // Deliberately unordered and mixed-label to exercise sorting/mapping.
    { start: 1560, end: 1620, label: 'Credits', votes: 1, verified: true, createdAt: '2026-01-01T00:00:00.000Z' },
    { start: 0, end: 92, label: 'Intro', votes: 3, verified: false, createdAt: '2026-01-01T00:00:00.000Z' },
    { start: 500, end: 530, label: 'Sponsor', votes: 0, verified: false, createdAt: '2026-01-01T00:00:00.000Z' },
    { start: 100, end: 160, label: 'Recap', votes: 2, verified: false, createdAt: '2026-01-01T00:00:00.000Z' },
    { start: 1500, end: 1560, label: 'Outro', votes: 0, verified: false, createdAt: '2026-01-01T00:00:00.000Z' }
];

jest.mock('../../src/services/apiKey', () => ({
    validateApiKey: jest.fn(),
    trackUsage: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('../../src/services/skip-service', () => ({
    getSegments: jest.fn(async (videoId) => videoId === 'tt0903747:1:1' ? EPISODE_SEGMENTS : []),
    getSegmentsWithFallback: jest.fn(async (videoId) => videoId === 'tt0903747:1:1' ? EPISODE_SEGMENTS : []),
    addSkipSegment: jest.fn(),
    getSegmentCount: jest.fn(),
    getAllSegmentsFlat: jest.fn(),
    getSegmentsSince: jest.fn()
}));

const apiKeyService = require('../../src/services/apiKey');
const v1Router = require('../../src/routes/v1');
const sb = require('../../src/utils/sponsorblock');

const app = express();
app.use(express.json());
app.use('/api/v1', v1Router);

const READ_KEY = { _id: 'key-read', userId: 'u1', permissions: ['read:segments', 'read:stats'] };
const WRITE_ONLY_KEY = { _id: 'key-write', userId: 'u2', permissions: ['write:segments'] };

beforeEach(() => {
    jest.clearAllMocks();
    apiKeyService.validateApiKey.mockImplementation(async (key) =>
        key === 'read-key' ? READ_KEY : key === 'write-key' ? WRITE_ONLY_KEY : null);
});

const get = (qs, key = 'read-key') =>
    request(app).get(`/api/v1/skipSegments?${qs}`).set('x-api-key', key);

describe('GET /api/v1/skipSegments', () => {
    it('returns SponsorBlock-shaped segments, sorted by start, unmapped labels omitted', async () => {
        const res = await get('videoID=tt0903747:1:1');
        expect(res.statusCode).toBe(200);
        expect(Array.isArray(res.body)).toBe(true);
        // 5 stored segments, 'Sponsor' has no SponsorBlock category -> 4 out.
        expect(res.body).toHaveLength(4);
        expect(res.body.map(s => s.segment[0])).toEqual([0, 100, 1500, 1560]);

        const intro = res.body[0];
        expect(intro.segment).toEqual([0, 92]);
        expect(intro.category).toBe('intro');
        expect(intro.actionType).toBe('skip');
        expect(intro.votes).toBe(3);
        expect(intro.locked).toBe(0);
        expect(intro.UUID).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        // No contributor identity / fabricated duration leaks into the shape.
        expect(intro.userID).toBeUndefined();
        expect(intro.videoDuration).toBeUndefined();
    });

    it('maps Credits to outro with locked=1 for a verified segment', async () => {
        const res = await get('videoID=tt0903747:1:1&category=outro');
        expect(res.statusCode).toBe(200);
        expect(res.body).toHaveLength(2); // Outro + Credits
        expect(res.body.every(s => s.category === 'outro')).toBe(true);
        const credits = res.body.find(s => s.segment[0] === 1560);
        expect(credits.locked).toBe(1);
    });

    it('maps Recap to preview, not intro', async () => {
        const res = await get('videoID=tt0903747:1:1&categories=' + encodeURIComponent('["preview"]'));
        expect(res.statusCode).toBe(200);
        expect(res.body).toHaveLength(1);
        expect(res.body[0].category).toBe('preview');
        expect(res.body[0].segment).toEqual([100, 160]);
    });

    it('filters by the categories JSON array', async () => {
        const res = await get('videoID=tt0903747:1:1&categories=' + encodeURIComponent('["intro","outro"]'));
        expect(res.statusCode).toBe(200);
        expect(res.body.map(s => s.category)).toEqual(['intro', 'outro', 'outro']);
    });

    it('derives stable UUIDs across requests', async () => {
        const a = await get('videoID=tt0903747:1:1');
        const b = await get('videoID=tt0903747:1:1');
        expect(a.body.map(s => s.UUID)).toEqual(b.body.map(s => s.UUID));
        expect(new Set(a.body.map(s => s.UUID)).size).toBe(a.body.length);
    });

    it('404s for an unknown videoID (SponsorBlock semantics)', async () => {
        const res = await get('videoID=tt9999999:9:9');
        expect(res.statusCode).toBe(404);
    });

    it('404s when the category filter matches nothing', async () => {
        const res = await get('videoID=tt0903747:1:1&categories=' + encodeURIComponent('["sponsor"]'));
        expect(res.statusCode).toBe(404);
    });

    it('404s when actionTypes excludes skip, 200s when it includes it', async () => {
        const mute = await get('videoID=tt0903747:1:1&actionTypes=' + encodeURIComponent('["mute"]'));
        expect(mute.statusCode).toBe(404);
        const skip = await get('videoID=tt0903747:1:1&actionTypes=' + encodeURIComponent('["skip"]'));
        expect(skip.statusCode).toBe(200);
    });

    it('400s when videoID is missing', async () => {
        const res = await get('category=intro');
        expect(res.statusCode).toBe(400);
    });

    it('requires authentication', async () => {
        const res = await request(app).get('/api/v1/skipSegments?videoID=tt0903747:1:1');
        expect(res.statusCode).toBe(401);
    });

    it('requires the read:segments permission', async () => {
        const res = await get('videoID=tt0903747:1:1', 'write-key');
        expect(res.statusCode).toBe(403);
    });
});

describe('sponsorblock utils', () => {
    it('maps labels case-insensitively and rejects unknown labels', () => {
        expect(sb.categoryForLabel('Intro')).toBe('intro');
        expect(sb.categoryForLabel('OP')).toBe('intro');
        expect(sb.categoryForLabel('credits')).toBe('outro');
        expect(sb.categoryForLabel('Recap')).toBe('preview');
        expect(sb.categoryForLabel('Preview')).toBe('preview');
        expect(sb.categoryForLabel('Sponsor')).toBeNull();
        expect(sb.categoryForLabel(undefined)).toBe('intro'); // stored default
    });

    it('segmentUuid is deterministic and input-sensitive', () => {
        const a = sb.segmentUuid('tt0903747:1:1', 'intro', 0, 92);
        expect(sb.segmentUuid('tt0903747:1:1', 'intro', 0, 92)).toBe(a);
        expect(sb.segmentUuid('tt0903747:1:1', 'intro', 0, 93)).not.toBe(a);
        expect(sb.segmentUuid('tt0903747:1:2', 'intro', 0, 92)).not.toBe(a);
    });
});
