// Route-level coverage for arm114: community review voting is gated
// behind a signed-in session (owner decision, Dec 30, 2026). The
// review queue stays readable signed out; only casting a ballot
// requires the account session, and anonymous attempts get a clean
// 401 instead of reaching the write path. (Before this gate the vote
// route carried no auth check at all.)
//
// The harness mirrors tests/unit/external-read-routes.test.js: the
// segment service is mocked, the ID map services run for real on
// mocked repositories, and a test middleware stands in for the
// express-openid-connect session so each case controls req.oidc.

const express = require('express');
const request = require('supertest');

jest.mock('../../src/middleware/apiAuth', () => ({
    apiKeyAuth: (req, res, next) => next(),
    publicReadAuth: (req, res, next) => next(),
    createRateLimiter: () => (req, res, next) => next(),
    requirePermission: () => (req, res, next) => next()
}));

jest.mock('../../src/services/skip-service', () => ({
    getSegmentsWithFallback: jest.fn(async () => []),
    getSegments: jest.fn(async () => []),
    getShowSegmentSummary: jest.fn(async () => null),
    getShowSegmentRows: jest.fn(async () => []),
    buildShowSegmentSummary: jest.fn(async () => null),
    voteSegment: jest.fn(async () => ({ votes: 4, verified: false })),
    getReviewGroups: jest.fn(async () => ([{
        videoId: 'tt0903747:1:1',
        label: 'Intro',
        candidates: [{ start: 0, end: 92, votes: 3 }],
        scaleEnd: 102
    }])),
    getCurrentSegment: jest.fn(async () => null)
}));

jest.mock('../../src/services/user-service', () => ({ updateUserStats: jest.fn(async () => { }) }));
jest.mock('../../src/services/catalog', () => ({
    getShowMetaByImdbId: jest.fn(async () => null),
    getShowByImdbId: jest.fn(async () => ({ title: 'Breaking Bad' }))
}));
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

jest.mock('../../src/repositories/external-id-map.repository', () => ({
    findSeason: jest.fn(async () => null),
    findShows: jest.fn(async () => []),
    findSeasons: jest.fn(async () => []),
    getMeta: jest.fn(async () => ({ refreshedAt: new Date() })),
    countEntries: jest.fn(async () => 0),
    replaceEntries: jest.fn(async () => { })
}));

jest.mock('../../src/repositories/absence.repository', () => ({
    insert: jest.fn(async (doc) => ({ ...doc, _id: 'id1' })),
    findById: jest.fn(async () => null),
    findActive: jest.fn(async () => null),
    findPending: jest.fn(async () => []),
    findApproved: jest.fn(async () => []),
    findApprovedForShow: jest.fn(async () => []),
    findResolved: jest.fn(async () => []),
    updateStatus: jest.fn(async () => null),
    supersede: jest.fn(async () => 0),
    supersedeSeries: jest.fn(async () => 0)
}));
jest.mock('../../src/repositories/skip.repository', () => ({
    findByFullId: jest.fn(async () => null)
}));
jest.mock('axios');

const skipService = require('../../src/services/skip-service');
const v1Router = require('../../src/routes/v1');

// 'in': authenticated session. 'out': session middleware ran, nobody
// signed in. 'absent': no session middleware at all (req.oidc unset).
let sessionMode = 'out';
const app = express();
app.use(express.json());
app.use((req, res, next) => {
    if (sessionMode === 'in') {
        req.oidc = { isAuthenticated: () => true, user: { sub: 'auth0|tester' } };
    } else if (sessionMode === 'out') {
        req.oidc = { isAuthenticated: () => false, user: undefined };
    }
    next();
});
app.use('/api/v1', v1Router);

const VOTE_BODY = { start: 0, end: 92, label: 'Intro', vote: 1 };

beforeEach(() => {
    jest.clearAllMocks();
    sessionMode = 'out';
    skipService.voteSegment.mockImplementation(async () => ({ votes: 4, verified: false }));
});

describe('POST /api/v1/segments/:videoId/vote (arm114 sign-in gate)', () => {
    it('answers 401 and records nothing when there is no session middleware', async () => {
        sessionMode = 'absent';
        const res = await request(app).post('/api/v1/segments/tt0903747:1:1/vote').send(VOTE_BODY);
        expect(res.statusCode).toBe(401);
        expect(res.body).toEqual({ error: 'Sign in to vote' });
        expect(skipService.voteSegment).not.toHaveBeenCalled();
    });

    it('answers 401 and records nothing for a signed-out visitor', async () => {
        sessionMode = 'out';
        const res = await request(app).post('/api/v1/segments/tt0903747:1:1/vote').send(VOTE_BODY);
        expect(res.statusCode).toBe(401);
        expect(res.body).toEqual({ error: 'Sign in to vote' });
        expect(skipService.voteSegment).not.toHaveBeenCalled();
    });

    it('records the ballot for a signed-in reviewer, same response shape as before', async () => {
        sessionMode = 'in';
        const res = await request(app).post('/api/v1/segments/tt0903747:1:1/vote').send(VOTE_BODY);
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({ success: true, votes: 4, verified: false });
        expect(skipService.voteSegment).toHaveBeenCalledTimes(1);
    });

    it('keeps the review queue readable signed out', async () => {
        sessionMode = 'out';
        const res = await request(app).get('/api/v1/review/groups?limit=5');
        expect(res.statusCode).toBe(200);
        expect(Array.isArray(res.body.groups)).toBe(true);
        expect(res.body.groups).toHaveLength(1);
        expect(res.body.groups[0].title).toBe('Breaking Bad');
    });
});
