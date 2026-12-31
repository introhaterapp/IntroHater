// Live Mark Phase 2 (arm137): the session absence door on
// POST /api/submit, boundary snapping, the zoom strip window
// math, multiple drafts per episode in the store, and the
// player's absence submit mapping.
//
// The door contract (design spec sections 2.7 and 8.2): the
// session door takes the same { absent: true, label } shape as
// the device and API-key doors of POST /api/v1/segments, routes
// to the same absence service, and answers in the /api/submit
// dialect. It requires the site session itself (a debrid key
// alone is not enough) and never moves segment stats.

process.env.TOKEN_SECRET = 'test-secret';

const express = require('express');
const request = require('supertest');
const path = require('path');
const fs = require('fs');
const os = require('os');

jest.mock('../../src/middleware/debridAuth', () => ({
    requireDebridAuth: (req, res, next) => { req.userId = 'rd:debrid-user'; next(); },
    // Mirrors the real middleware's shape: an authenticated OIDC
    // session wins and binds the session subject; anything else
    // falls through to the debrid identity.
    sessionOrDebridAuth: (req, res, next) => {
        if (req.oidc && typeof req.oidc.isAuthenticated === 'function' && req.oidc.isAuthenticated()) {
            req.userId = req.oidc.user.sub;
            return next();
        }
        req.userId = 'rd:debrid-user';
        next();
    },
    verifyDebridKey: jest.fn().mockResolvedValue(true),
    DEBRID_PROVIDERS: {},
}));

jest.mock('../../src/services/skip-service', () => ({
    reportSegment: jest.fn().mockResolvedValue(undefined),
    addSkipSegment: jest.fn(),
}));

jest.mock('../../src/services/user-service', () => ({
    updateUserStats: jest.fn().mockResolvedValue(undefined),
    incrementSavedTime: jest.fn().mockResolvedValue(undefined),
    getUserToken: jest.fn().mockResolvedValue(null),
    storeUserToken: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/absence-assertions', () => ({
    submitAbsence: jest.fn(),
    normalizeLabel: (label) => {
        if (typeof label !== 'string') return null;
        const hit = ['Intro', 'Recap', 'Credits'].find(
            (l) => l.toLowerCase() === label.trim().toLowerCase(),
        );
        return hit || null;
    },
}));

const skipService = require('../../src/services/skip-service');
const userService = require('../../src/services/user-service');
const absenceAssertions = require('../../src/services/absence-assertions');
const submissionsRouter = require('../../src/routes/submissions');

const app = express();
app.use(express.json());
app.use((req, res, next) => {
    if (req.headers['x-test-session'] === '1') {
        req.oidc = { isAuthenticated: () => true, user: { sub: 'auth0|session-user' } };
    }
    next();
});
app.use('/api', submissionsRouter);

const ABSENT_INTRO = { imdbID: 'tt0903747', season: 1, episode: 1, absent: true, label: 'Intro' };

describe('POST /api/submit absence shape (arm137)', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        absenceAssertions.submitAbsence.mockResolvedValue({
            assertion: { _id: 'abs123', label: 'Intro', status: 'pending' },
        });
    });

    it('accepts an absence assertion under the session identity and answers 201 in the submit dialect', async () => {
        const res = await request(app)
            .post('/api/submit')
            .set('x-test-session', '1')
            .send(ABSENT_INTRO);

        expect(res.statusCode).toBe(201);
        expect(res.body.success).toBe(true);
        expect(res.body.absence).toEqual({
            id: 'abs123',
            videoId: 'tt0903747:1:1',
            label: 'Intro',
            status: 'pending',
        });
        expect(absenceAssertions.submitAbsence).toHaveBeenCalledWith({
            fullId: 'tt0903747:1:1',
            label: 'Intro',
            userId: 'auth0|session-user',
        });
        // Absence assertions never move the segment stats, on any door.
        expect(userService.updateUserStats).not.toHaveBeenCalled();
        expect(skipService.addSkipSegment).not.toHaveBeenCalled();
    });

    it('answers 409 with the duplicate copy when an assertion is already on file', async () => {
        absenceAssertions.submitAbsence.mockResolvedValue({ conflict: 'duplicate' });
        const res = await request(app)
            .post('/api/submit')
            .set('x-test-session', '1')
            .send(ABSENT_INTRO);

        expect(res.statusCode).toBe(409);
        expect(res.body.success).toBe(false);
        expect(res.body.conflict).toBe('duplicate');
        expect(res.body.error).toBe('Someone already reported that. Thanks.');
    });

    it('answers 409 with the verified copy when a verified segment exists', async () => {
        absenceAssertions.submitAbsence.mockResolvedValue({ conflict: 'verified-exists' });
        const res = await request(app)
            .post('/api/submit')
            .set('x-test-session', '1')
            .send(ABSENT_INTRO);

        expect(res.statusCode).toBe(409);
        expect(res.body.conflict).toBe('verified-exists');
        expect(res.body.error).toBe('A verified Intro already exists for this episode.');
    });

    it('rejects a debrid-only request: the absence shape requires the session itself', async () => {
        const res = await request(app).post('/api/submit').send(ABSENT_INTRO);

        expect(res.statusCode).toBe(401);
        expect(res.body.success).toBe(false);
        expect(res.body.error).toBe('Sign in to send this in.');
        expect(absenceAssertions.submitAbsence).not.toHaveBeenCalled();
    });

    it('maps the service validation error for a non-absence label to a 400', async () => {
        absenceAssertions.submitAbsence.mockImplementation(async () => {
            const err = new Error('Absence assertions cover Intro, Recap and Credits only');
            err.isValidationError = true;
            throw err;
        });
        const res = await request(app)
            .post('/api/submit')
            .set('x-test-session', '1')
            .send({ ...ABSENT_INTRO, label: 'Preview' });

        expect(res.statusCode).toBe(400);
        expect(res.body.success).toBe(false);
        expect(res.body.error).toBe('Absence assertions cover Intro, Recap and Credits only');
    });

    it('rejects an absence report without a specific episode before the service runs', async () => {
        const res = await request(app)
            .post('/api/submit')
            .set('x-test-session', '1')
            .send({ imdbID: 'tt0903747', absent: true, label: 'Intro' });

        expect(res.statusCode).toBe(400);
        expect(res.body.error).toBe(
            'An absence report needs one specific episode, with its season and episode numbers.',
        );
        expect(absenceAssertions.submitAbsence).not.toHaveBeenCalled();
    });

    it('rejects a malformed show ID before the service runs', async () => {
        const res = await request(app)
            .post('/api/submit')
            .set('x-test-session', '1')
            .send({ ...ABSENT_INTRO, imdbID: 'not-an-id' });

        expect(res.statusCode).toBe(400);
        expect(absenceAssertions.submitAbsence).not.toHaveBeenCalled();
    });

    it('leaves the segment path through the same door untouched', async () => {
        const segment = { start: 0, end: 92.5, label: 'Intro' };
        skipService.addSkipSegment.mockResolvedValue(segment);
        const res = await request(app)
            .post('/api/submit')
            .set('x-test-session', '1')
            .send({ imdbID: 'tt0903747', season: 1, episode: 1, start: 0, end: 92.5, label: 'Intro' });

        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
        expect(res.body.segment).toEqual(segment);
        expect(absenceAssertions.submitAbsence).not.toHaveBeenCalled();
    });
});

/* ---------------- client: marking module ---------------- */

function bundle(entry) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-mark2-'));
    const outfile = path.join(dir, 'bundle.cjs');
    require('esbuild').buildSync({
        entryPoints: [path.resolve(__dirname, entry)],
        platform: 'node',
        bundle: true,
        outfile,
    });
    return require(outfile);
}

const marking = bundle('../../web/src/player/lib/player/marking.ts');
const api = bundle('../../web/src/player/lib/api.ts');

const {
    capturePoint,
    snapBoundary,
    zoomWindowFor,
    timeToStripX,
    stripXToTime,
    listMarkDrafts,
    upsertMarkDraft,
    removeMarkDraft,
    loadMarkDraft,
    clearMarkDraft,
    setMarkResume,
    takeMarkResume,
    takeMarkResumeDraft,
    MARK_DRAFTS_KEY,
} = marking;
const { submitAbsenceSession } = api;

function memStorage() {
    const map = new Map();
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: (k) => map.delete(k),
        _map: map,
    };
}

describe('snapping (spec 6.3)', () => {
    const existing = [{ label: 'Intro', start: 85, end: 182.1 }];

    it('snaps a nudge landing within 0.75s of a segment edge, and says which edge', () => {
        const out = snapBoundary(85.4, { existing, fromValue: 90 });
        expect(out.value).toBe(85);
        expect(out.snappedTo).toEqual({ kind: 'segment', at: 85 });
    });

    it('does not snap outside the segment window', () => {
        const out = snapBoundary(84.0, { existing, fromValue: 90 });
        expect(out.value).toBe(84.0);
        expect(out.snappedTo).toBeNull();
    });

    it('snaps to a chapter edge within 1.5s when no segment edge is near', () => {
        const out = snapBoundary(301.2, { existing: [], chapters: [300], fromValue: 290 });
        expect(out.value).toBe(300);
        expect(out.snappedTo).toEqual({ kind: 'chapter', at: 300 });
    });

    it('prefers a segment edge over a chapter edge when both are in range', () => {
        const out = snapBoundary(100.4, {
            existing: [{ label: 'Recap', start: 100.5, end: 140 }],
            chapters: [100.2],
            fromValue: 95,
        });
        expect(out.value).toBe(100.5);
        expect(out.snappedTo?.kind).toBe('segment');
    });

    it('never snaps a boundary already sitting on an edge: the next step moves off it', () => {
        const out = snapBoundary(85.1, { existing, fromValue: 85 });
        expect(out.value).toBe(85.1);
        expect(out.snappedTo).toBeNull();
    });

    it('never snaps a live capture', () => {
        const res = capturePoint({ label: 'Intro', start: null, end: null }, 'start', 85.4, 1800);
        expect(res.draft.start).toBe(85.4);
    });
});

describe('zoom strip window math', () => {
    it('centers the window on the active boundary', () => {
        expect(zoomWindowFor(100, 60, 1800)).toEqual({ from: 70, to: 130 });
    });
    it('clamps the window at both ends of the file', () => {
        expect(zoomWindowFor(10, 60, 1800)).toEqual({ from: 0, to: 60 });
        expect(zoomWindowFor(1790, 60, 1800)).toEqual({ from: 1740, to: 1800 });
    });
    it('never opens wider than the file', () => {
        expect(zoomWindowFor(100, 5000, 1800)).toEqual({ from: 0, to: 1800 });
    });
    it('maps times and fractions both ways', () => {
        const win = { from: 70, to: 130 };
        expect(timeToStripX(100, win)).toBe(0.5);
        expect(stripXToTime(0.5, win)).toBe(100);
        expect(stripXToTime(2, win)).toBe(130);
    });
});

describe('multiple drafts per episode (Phase 2 store)', () => {
    const EP = 'tt0903747:1:105';

    it('holds two drafts for one episode, independently', () => {
        const s = memStorage();
        upsertMarkDraft(s, EP, { id: 'a', label: 'Intro', start: 85, end: 182 }, 1000);
        upsertMarkDraft(s, EP, { id: 'b', label: 'Credits', start: 1700, end: 1800 }, 2000);
        const list = listMarkDrafts(s, EP, 3000);
        expect(list.map((d) => d.id)).toEqual(['a', 'b']);
        // The Phase 1 read still returns the most recent draft,
        // with exactly the Phase 1 shape.
        expect(loadMarkDraft(s, EP, 3000)).toEqual({ label: 'Credits', start: 1700, end: 1800 });
    });

    it('updates a draft in place by id instead of duplicating it', () => {
        const s = memStorage();
        upsertMarkDraft(s, EP, { id: 'a', label: 'Intro', start: 85, end: 182 }, 1000);
        upsertMarkDraft(s, EP, { id: 'a', label: 'Intro', start: 84, end: 182 }, 2000);
        const list = listMarkDrafts(s, EP, 3000);
        expect(list).toHaveLength(1);
        expect(list[0].start).toBe(84);
    });

    it('removes one draft and leaves the other', () => {
        const s = memStorage();
        upsertMarkDraft(s, EP, { id: 'a', label: 'Intro', start: 85, end: 182 }, 1000);
        upsertMarkDraft(s, EP, { id: 'b', label: 'Recap', start: 10, end: 40 }, 2000);
        removeMarkDraft(s, EP, 'a');
        const list = listMarkDrafts(s, EP, 3000);
        expect(list.map((d) => d.id)).toEqual(['b']);
        clearMarkDraft(s, EP);
        expect(listMarkDrafts(s, EP, 3000)).toEqual([]);
    });

    it('migrates a Phase 1 single-draft record into the list', () => {
        const s = memStorage();
        s.setItem(
            MARK_DRAFTS_KEY,
            JSON.stringify({ [EP]: { label: 'Intro', start: 1, end: 5, savedAt: 1000 } }),
        );
        const list = listMarkDrafts(s, EP, 2000);
        expect(list).toHaveLength(1);
        expect(typeof list[0].id).toBe('string');
        expect(loadMarkDraft(s, EP, 2000)).toEqual({ label: 'Intro', start: 1, end: 5 });
    });

    it('expires drafts per draft, not per episode', () => {
        const s = memStorage();
        const day = 24 * 3600 * 1000;
        const t0 = 1000000;
        upsertMarkDraft(s, EP, { id: 'old', label: 'Intro', start: 1, end: 5 }, t0);
        upsertMarkDraft(s, EP, { id: 'new', label: 'Recap', start: 9, end: 20 }, t0 + 20 * day);
        const list = listMarkDrafts(s, EP, t0 + 31 * day);
        expect(list.map((d) => d.id)).toEqual(['new']);
    });

    it('carries the edited draft id through the guest sign-in round trip', () => {
        const s = memStorage();
        setMarkResume(s, EP, 5000, 'draft-x');
        expect(takeMarkResumeDraft(s, EP, 5001)).toEqual({ took: true, draftId: 'draft-x' });
        setMarkResume(s, EP, 5000);
        expect(takeMarkResume(s, EP, 5001)).toBe(true);
    });
});

describe('submitAbsenceSession response mapping', () => {
    const payload = { imdbID: 'tt0903747', season: 1, episode: 1, label: 'Intro' };
    function stubFetch(status, body, capture) {
        return async (url, init) => {
            if (capture) capture.push({ url, init });
            return { status, ok: status >= 200 && status < 300, json: async () => body };
        };
    }

    it('posts the absent shape, with no times, and maps 201 to stored', async () => {
        const calls = [];
        const res = await submitAbsenceSession(
            payload,
            stubFetch(201, { success: true, absence: { id: 'a1' } }, calls),
        );
        expect(res).toEqual({ kind: 'stored' });
        expect(calls).toHaveLength(1);
        expect(calls[0].url).toMatch(/\/api\/submit$/);
        const body = JSON.parse(calls[0].init.body);
        expect(body).toEqual({ imdbID: 'tt0903747', season: 1, episode: 1, absent: true, label: 'Intro' });
        expect(body.start).toBeUndefined();
        expect(body.end).toBeUndefined();
    });

    it('maps both 409 conflicts with the server message', async () => {
        const dup = await submitAbsenceSession(
            payload,
            stubFetch(409, { success: false, conflict: 'duplicate', error: 'Someone already reported that. Thanks.' }),
        );
        expect(dup).toEqual({
            kind: 'conflict',
            conflict: 'duplicate',
            error: 'Someone already reported that. Thanks.',
        });
        const ver = await submitAbsenceSession(
            payload,
            stubFetch(409, { success: false, conflict: 'verified-exists', error: 'A verified Intro already exists for this episode.' }),
        );
        expect(ver.kind).toBe('conflict');
        expect(ver.conflict).toBe('verified-exists');
    });

    it('maps 400, 401, 429, and a transport failure', async () => {
        expect(
            await submitAbsenceSession(payload, stubFetch(400, { success: false, error: 'Nope.' })),
        ).toEqual({ kind: 'invalid', error: 'Nope.' });
        expect(await submitAbsenceSession(payload, stubFetch(401, {}))).toEqual({ kind: 'auth' });
        expect(await submitAbsenceSession(payload, stubFetch(429, {}))).toEqual({ kind: 'rate' });
        expect(
            await submitAbsenceSession(payload, async () => { throw new Error('down'); }),
        ).toEqual({ kind: 'network' });
    });
});
