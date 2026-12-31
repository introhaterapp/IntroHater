// Live Mark (arm132): the in-player segment submission Phase 1
// MVP. The pure pieces are bundled from their TS modules with
// esbuild, in the player's existing node suite style: the
// marking state machine (capture order, swap rule, clamps,
// minimum length), the IoU bands against the server's own rule,
// the draft store round trip and expiry, the engine's local
// segment injection and one-shot preview, and the submit
// response mapping against a stubbed endpoint.

const path = require('path');
const fs = require('fs');
const os = require('os');

function bundle(entry) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-mark-'));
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
const engineMod = bundle('../../web/src/player/lib/player/engine.ts');
const api = bundle('../../web/src/player/lib/api.ts');

const {
    capturePoint,
    nudgeBoundary,
    parseMarkTime,
    applyTypedTime,
    fmtTenths,
    segmentIoU,
    evaluateDraft,
    frameStepSeconds,
    saveMarkDraft,
    loadMarkDraft,
    clearMarkDraft,
    setMarkResume,
    takeMarkResume,
    MARK_DRAFTS_KEY,
} = marking;
const { PlayerEngine } = engineMod;
const { submitSegmentSession, fetchSession } = api;

function memStorage() {
    const map = new Map();
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: (k) => map.delete(k),
        _map: map,
    };
}

/* ---------------- capture state machine ---------------- */

test('capture in order: start then end, both set events', () => {
    let d = { label: 'Intro', start: null, end: null };
    let r = capturePoint(d, 'start', 85.4, 3000);
    expect(r.event).toBe('set');
    d = r.draft;
    r = capturePoint(d, 'end', 182.1, 3000);
    expect(r.event).toBe('set');
    expect(r.draft).toEqual({ label: 'Intro', start: 85.4, end: 182.1 });
});

test('capture out of order swaps, with the swapped event', () => {
    // Set end tapped at the earlier moment: the second capture
    // inverts the pair, and the values swap so start is first.
    let d = { label: 'Intro', start: null, end: null };
    d = capturePoint(d, 'end', 85.4, 3000).draft;
    const r = capturePoint(d, 'start', 182.1, 3000);
    expect(r.event).toBe('swapped');
    expect(r.draft.start).toBe(85.4);
    expect(r.draft.end).toBe(182.1);
});

test('end captured first, then an earlier start, needs no swap', () => {
    let d = { label: 'Intro', start: null, end: null };
    d = capturePoint(d, 'end', 182.1, 3000).draft;
    const r = capturePoint(d, 'start', 85.4, 3000);
    expect(r.event).toBe('set');
    expect(r.draft.start).toBe(85.4);
    expect(r.draft.end).toBe(182.1);
});

test('re-capturing a set point reports moved and replaces it', () => {
    const d = { label: 'Intro', start: 85.4, end: 182.1 };
    const r = capturePoint(d, 'start', 90, 3000);
    expect(r.event).toBe('moved');
    expect(r.draft.start).toBe(90);
    expect(r.draft.end).toBe(182.1);
});

test('a pair closer than a second is refused and the draft is unchanged', () => {
    const d = { label: 'Intro', start: 85.4, end: null };
    const r = capturePoint(d, 'end', 85.9, 3000);
    expect(r.event).toBe('too-short');
    expect(r.draft).toEqual(d);
});

test('exactly one second is accepted', () => {
    const d = { label: 'Intro', start: 85, end: null };
    const r = capturePoint(d, 'end', 86, 3000);
    expect(r.event).toBe('set');
    expect(r.draft.end).toBe(86);
});

test('captures clamp to the duration and to zero', () => {
    const d = { label: 'Intro', start: null, end: null };
    expect(capturePoint(d, 'start', -5, 3000).draft.start).toBe(0);
    expect(capturePoint(d, 'start', 4000, 3000).draft.start).toBe(3000);
});

/* ---------------- nudges and clamps ---------------- */

test('nudges move a boundary and clamp against the other boundary', () => {
    const d = { label: 'Intro', start: 85, end: 182 };
    expect(nudgeBoundary(d, 'start', 1, 3000).start).toBe(86);
    expect(nudgeBoundary(d, 'start', 500, 3000).start).toBe(181);
    expect(nudgeBoundary(d, 'end', -500, 3000).end).toBe(86);
    expect(nudgeBoundary(d, 'end', 5000, 3000).end).toBe(3000);
    expect(nudgeBoundary(d, 'start', -500, 3000).start).toBe(0);
});

test('nudging an unset boundary is a no-op', () => {
    const d = { label: 'Intro', start: null, end: 182 };
    expect(nudgeBoundary(d, 'start', 1, 3000)).toEqual(d);
});

/* ---------------- typed timecodes ---------------- */

test('the typed grammar matches the Contribute form', () => {
    expect(parseMarkTime('85')).toBe(85);
    expect(parseMarkTime('85.5')).toBe(85.5);
    expect(parseMarkTime('1:25')).toBe(85);
    expect(parseMarkTime('1:02:03')).toBe(3723);
    expect(parseMarkTime('1:60')).toBeNull();
    expect(parseMarkTime('0:60')).toBeNull();
    expect(parseMarkTime('abc')).toBeNull();
    expect(parseMarkTime('')).toBeNull();
    expect(parseMarkTime('1:2:3:4')).toBeNull();
    expect(parseMarkTime('-5')).toBeNull();
});

test('typed entry applies, clamps, and refuses junk without touching the draft', () => {
    const d = { label: 'Intro', start: 85, end: 182 };
    const ok = applyTypedTime(d, 'end', '3:30', 3000);
    expect(ok.ok).toBe(true);
    expect(ok.draft.end).toBe(210);
    const clamped = applyTypedTime(d, 'end', '1:20', 3000);
    expect(clamped.ok).toBe(true);
    expect(clamped.draft.end).toBe(86);
    const junk = applyTypedTime(d, 'end', 'later', 3000);
    expect(junk.ok).toBe(false);
    expect(junk.draft).toEqual(d);
});

test('fmtTenths renders whole seconds from the floor, not the round', () => {
    expect(fmtTenths(85.4)).toBe('1:25.4');
    expect(fmtTenths(85.6)).toBe('1:25.6');
    expect(fmtTenths(0)).toBe('0:00.0');
    expect(fmtTenths(3723.9)).toBe('1:02:03.9');
});

/* ---------------- duplicate and near, the server rule ---------------- */

test('segmentIoU is the server formula', () => {
    expect(segmentIoU({ start: 0, end: 100 }, { start: 0, end: 100 })).toBe(1);
    expect(segmentIoU({ start: 0, end: 100 }, { start: 200, end: 300 })).toBe(0);
    expect(segmentIoU({ start: 0, end: 100 }, { start: 50, end: 150 })).toBeCloseTo(1 / 3);
});

test('duplicate: same label at IoU 0.6 or above', () => {
    const existing = [{ label: 'Intro', start: 84, end: 183 }];
    const d = { label: 'Intro', start: 85, end: 182 };
    expect(evaluateDraft(d, existing)?.kind).toBe('duplicate');
});

test('the same span under a different label is not a duplicate', () => {
    const existing = [{ label: 'Credits', start: 84, end: 183 }];
    const d = { label: 'Intro', start: 85, end: 182 };
    const v = evaluateDraft(d, existing);
    expect(v?.kind).toBe('other-label');
});

test('near: same label in the IoU band, or a boundary within five seconds', () => {
    // IoU (120..183)/(84..240) = 63/156, about 0.40: the near band.
    const band = [{ label: 'Intro', start: 84, end: 240 }];
    expect(evaluateDraft({ label: 'Intro', start: 120, end: 183 }, band)?.kind).toBe('near');
    // IoU is under 0.25 here, but the starts sit 3 seconds apart.
    const closeStart = [{ label: 'Intro', start: 88, end: 120 }];
    expect(evaluateDraft({ label: 'Intro', start: 85, end: 300 }, closeStart)?.kind).toBe('near');
});

test('far from everything is no verdict; an incomplete draft is no verdict', () => {
    const existing = [{ label: 'Intro', start: 84, end: 183 }];
    expect(evaluateDraft({ label: 'Recap', start: 900, end: 960 }, existing)).toBeNull();
    expect(evaluateDraft({ label: 'Intro', start: 85, end: null }, existing)).toBeNull();
});

test('frame step: the file rate when known, else 1/24', () => {
    expect(frameStepSeconds(24)).toBeCloseTo(1 / 24);
    expect(frameStepSeconds(25)).toBeCloseTo(1 / 25);
    expect(frameStepSeconds(null)).toBeCloseTo(1 / 24);
    expect(frameStepSeconds(0)).toBeCloseTo(1 / 24);
});

/* ---------------- draft store ---------------- */

test('draft store round trip, keyed by episode', () => {
    const s = memStorage();
    saveMarkDraft(s, 'tt0903747:1:105', { label: 'Intro', start: 85.4, end: 182.1 }, 1000000);
    saveMarkDraft(s, 'tt0903747:1:106', { label: 'Credits', start: 1700, end: 1800 }, 1000000);
    expect(loadMarkDraft(s, 'tt0903747:1:105', 1000001)).toEqual({
        label: 'Intro',
        start: 85.4,
        end: 182.1,
    });
    expect(loadMarkDraft(s, 'tt0903747:1:106', 1000001)?.label).toBe('Credits');
    expect(loadMarkDraft(s, 'tt0000000:1:1', 1000001)).toBeNull();
    clearMarkDraft(s, 'tt0903747:1:105');
    expect(loadMarkDraft(s, 'tt0903747:1:105', 1000002)).toBeNull();
});

test('drafts expire after 30 days and are removed on read', () => {
    const s = memStorage();
    const t0 = 1000000;
    saveMarkDraft(s, 'tt1:1:1', { label: 'Intro', start: 1, end: 5 }, t0);
    const day = 24 * 3600 * 1000;
    expect(loadMarkDraft(s, 'tt1:1:1', t0 + 29 * day)).not.toBeNull();
    expect(loadMarkDraft(s, 'tt1:1:1', t0 + 31 * day)).toBeNull();
    expect(JSON.parse(s.getItem(MARK_DRAFTS_KEY))['tt1:1:1']).toBeUndefined();
});

test('an empty draft is never stored', () => {
    const s = memStorage();
    saveMarkDraft(s, 'tt1:1:1', { label: 'Intro', start: null, end: null }, 1000);
    expect(loadMarkDraft(s, 'tt1:1:1', 1001)).toBeNull();
});

test('the resume marker is single-use and episode-bound', () => {
    const s = memStorage();
    setMarkResume(s, 'tt1:1:1', 5000);
    expect(takeMarkResume(s, 'tt1:1:2', 5001)).toBe(false);
    setMarkResume(s, 'tt1:1:1', 5000);
    expect(takeMarkResume(s, 'tt1:1:1', 5001)).toBe(true);
    expect(takeMarkResume(s, 'tt1:1:1', 5002)).toBe(false);
});

/* ---------------- engine: local segments and preview ---------------- */

function classified(start, end, label) {
    return {
        start,
        end,
        label,
        mode: 'full',
        delta: 0,
        referenceDuration: 3000,
        reason: 'exact',
        scale: 1,
        offset: 0,
    };
}

test('local segments survive a fetched-set replacement and carry the mine flag', () => {
    const e = new PlayerEngine();
    e.setSegments([classified(10, 40, 'Intro')]);
    e.setLocalSegments([{ start: 100, end: 160, label: 'Recap', referenceDuration: 3000 }]);
    e.setSegments([classified(20, 50, 'Intro')]);
    const all = e.getSegments();
    expect(all.map((s) => s.start)).toEqual([20, 100]);
    expect(all.find((s) => s.start === 100)?.mine).toBe(true);
    expect(all.find((s) => s.start === 20)?.mine).toBeFalsy();
});

test('a local Intro auto-skips on a natural crossing, like any full segment', () => {
    const e = new PlayerEngine();
    e.setLocalSegments([{ start: 100, end: 160, label: 'Intro', referenceDuration: 3000 }]);
    expect(e.tick(99, 3000)).toEqual([]);
    const actions = e.tick(101, 3000);
    expect(actions).toHaveLength(1);
    expect(actions[0].kind).toBe('skip');
    expect(actions[0].target).toBe(160);
});

test('previewOnce: silent at the start crossing, one jump at the end, then spent', () => {
    const e = new PlayerEngine();
    e.previewOnce({ start: 100, end: 160, label: 'Intro' });
    expect(e.tick(97, 3000)).toEqual([]);
    expect(e.tick(120, 3000)).toEqual([]);
    const fired = e.tick(160, 3000);
    expect(fired).toHaveLength(1);
    expect(fired[0].kind).toBe('preview');
    expect(fired[0].target).toBe(160);
    expect(e.tick(161, 3000)).toEqual([]);
    // The draft never joined the segment list.
    expect(e.getSegments()).toEqual([]);
});

test('preview target clamps to duration minus half a second', () => {
    const e = new PlayerEngine();
    e.previewOnce({ start: 100, end: 160, label: 'Credits' });
    e.tick(120, 150);
    const fired = e.tick(160, 150);
    expect(fired[0].target).toBe(149.5);
});

test('a preview armed behind the playhead never fires, and disarm spends it', () => {
    const e = new PlayerEngine();
    e.notifySeeked(500);
    e.tick(500, 3000);
    e.previewOnce({ start: 100, end: 160, label: 'Intro' });
    expect(e.tick(501, 3000)).toEqual([]);
    const e2 = new PlayerEngine();
    e2.previewOnce({ start: 100, end: 160, label: 'Intro' });
    e2.disarmPreview();
    e2.tick(120, 3000);
    expect(e2.tick(160, 3000)).toEqual([]);
});

/* ---------------- submit: payload and response mapping ---------------- */

function stubFetch(status, json) {
    const calls = [];
    const fn = async (url, init) => {
        calls.push({ url, init });
        return { ok: status >= 200 && status < 300, status, json: async () => json };
    };
    fn.calls = calls;
    return fn;
}

const payload = {
    imdbID: 'tt0903747',
    season: 1,
    episode: 105,
    start: 85.4321,
    end: 182.1,
    label: 'Intro',
    sourceDuration: 3000.25,
};

test('submit posts the session payload at millisecond precision', async () => {
    const f = stubFetch(200, { success: true, segment: { start: 85.432, end: 182.1, label: 'Intro' } });
    const res = await submitSegmentSession(payload, f);
    expect(res.kind).toBe('stored');
    expect(res.segment?.start).toBe(85.432);
    const call = f.calls[0];
    expect(call.url).toMatch(/\/api\/submit$/);
    expect(call.init.method).toBe('POST');
    expect(call.init.credentials).toBe('same-origin');
    const body = JSON.parse(call.init.body);
    expect(body).toEqual({
        imdbID: 'tt0903747',
        season: 1,
        episode: 105,
        start: 85.432,
        end: 182.1,
        label: 'Intro',
        sourceDuration: 3000.25,
    });
});

test('sourceDuration is omitted when the duration is not finite', async () => {
    const f = stubFetch(200, { success: true, segment: { start: 1, end: 5, label: 'Intro' } });
    await submitSegmentSession({ ...payload, sourceDuration: Number.POSITIVE_INFINITY }, f);
    expect(JSON.parse(f.calls[0].init.body).sourceDuration).toBeUndefined();
});

test('the four failure shapes map to their kinds', async () => {
    expect((await submitSegmentSession(payload, stubFetch(200, { success: true, duplicate: true, segment: null }))).kind).toBe('duplicate');
    const invalid = await submitSegmentSession(payload, stubFetch(400, { success: false, error: 'Those times don\'t work.' }));
    expect(invalid).toEqual({ kind: 'invalid', error: 'Those times don\'t work.' });
    expect((await submitSegmentSession(payload, stubFetch(401, {}))).kind).toBe('auth');
    expect((await submitSegmentSession(payload, stubFetch(429, {}))).kind).toBe('rate');
    expect((await submitSegmentSession(payload, stubFetch(500, { success: false }))).kind).toBe('network');
    const boom = async () => { throw new Error('offline'); };
    expect((await submitSegmentSession(payload, boom)).kind).toBe('network');
});

test('the session probe maps auth state and fails closed to guest', async () => {
    const authed = async () => ({ ok: true, status: 200, json: async () => ({ authenticated: true, user: { name: 'Ada' } }) });
    expect(await fetchSession(authed)).toEqual({ authenticated: true, name: 'Ada' });
    const guest = async () => ({ ok: true, status: 200, json: async () => ({ authenticated: false }) });
    expect(await fetchSession(guest)).toEqual({ authenticated: false, name: null });
    const down = async () => { throw new Error('offline'); };
    expect(await fetchSession(down)).toEqual({ authenticated: false, name: null });
});
