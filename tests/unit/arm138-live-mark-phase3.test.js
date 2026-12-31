// Live Mark Phase 3 (arm138): the haptics settings toggle, the
// series-apply confirm behind POST /api/submit's existing
// applyToSeries shape, and the wiring pins for the sheet, the
// settings surface, and the skip-list action.
//
// The contract (design spec section 8.4): series apply is a
// deliberate, confirmed action. The door already accepted
// applyToSeries; Phase 3 adds the client flow around it: the
// action lives only on a timing the viewer just submitted, the
// confirm names every episode the series timing would cover
// (grouped by the pure helper tested here), nothing is sent
// until Apply is pressed, and cancelling sends nothing. The
// haptics gate defaults to on (the Phase 1 behavior) and every
// vibration call site honors it.

const path = require('path');
const fs = require('fs');
const os = require('os');

function bundle(entry) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-mark3-'));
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
const state = bundle('../../web/src/player/lib/player/state.ts');

const {
    setMarkHapticsEnabled,
    markHapticsEnabled,
    markBuzz,
    groupEpisodesBySeason,
    countEpisodeGroups,
} = marking;
const { submitSegmentSession } = api;
const { loadPlayerSettings, savePlayerSettings } = state;

/* ---------------- the haptics gate ---------------- */

describe('haptics gate (Phase 3)', () => {
    let vibrate;
    beforeEach(() => {
        vibrate = jest.fn();
        Object.defineProperty(globalThis, 'navigator', {
            value: { vibrate },
            configurable: true,
        });
        setMarkHapticsEnabled(true);
    });

    it('defaults to on: the Phase 1 behavior before the toggle existed', () => {
        expect(markHapticsEnabled()).toBe(true);
        markBuzz(10);
        expect(vibrate).toHaveBeenCalledWith(10);
    });

    it('passes patterns through untouched (the submit success double pulse)', () => {
        markBuzz([15, 40, 15]);
        expect(vibrate).toHaveBeenCalledWith([15, 40, 15]);
    });

    it('silences every call while off, and restores them when back on', () => {
        setMarkHapticsEnabled(false);
        expect(markHapticsEnabled()).toBe(false);
        markBuzz(10);
        markBuzz([15, 40, 15]);
        expect(vibrate).not.toHaveBeenCalled();
        setMarkHapticsEnabled(true);
        markBuzz(10);
        expect(vibrate).toHaveBeenCalledTimes(1);
    });

    it('is a safe no-op where the device has no vibration API', () => {
        Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
        expect(() => markBuzz(10)).not.toThrow();
    });
});

/* ---------------- player settings ---------------- */

describe('player settings: the haptics field', () => {
    function memKv(seed) {
        const map = new Map(Object.entries(seed || {}));
        return {
            get: async (k) => map.get(k),
            set: async (k, v) => map.set(k, v),
            _map: map,
        };
    }

    it('reads as on when nothing was ever saved', async () => {
        await expect(loadPlayerSettings(memKv())).resolves.toEqual({ allow4k: false, haptics: true });
    });

    it('reads as on for a settings file saved before the toggle existed', async () => {
        const kv = memKv({ 'ihPlayer.settings': { allow4k: true } });
        await expect(loadPlayerSettings(kv)).resolves.toEqual({ allow4k: true, haptics: true });
    });

    it('round-trips an explicit off through save and load', async () => {
        const kv = memKv();
        await savePlayerSettings(kv, { allow4k: false, haptics: false });
        await expect(loadPlayerSettings(kv)).resolves.toEqual({ allow4k: false, haptics: false });
    });
});

/* ---------------- series-apply episode grouping ---------------- */

describe('groupEpisodesBySeason (the confirm list)', () => {
    it('groups, sorts, and de-duplicates', () => {
        const groups = groupEpisodesBySeason([
            { season: 2, episode: 3 },
            { season: 1, episode: 2 },
            { season: 1, episode: 1 },
            { season: 2, episode: 3 },
            { season: 1, episode: 10 },
            { season: 2, episode: 1 },
        ]);
        expect(groups).toEqual([
            { season: 1, episodes: [1, 2, 10] },
            { season: 2, episodes: [1, 3] },
        ]);
        expect(countEpisodeGroups(groups)).toBe(5);
    });

    it('keeps season 0 (specials) as its own group, first', () => {
        const groups = groupEpisodesBySeason([
            { season: 1, episode: 1 },
            { season: 0, episode: 2 },
        ]);
        expect(groups.map((g) => g.season)).toEqual([0, 1]);
    });

    it('drops malformed rows instead of naming them', () => {
        const groups = groupEpisodesBySeason([
            { season: 1, episode: 1 },
            { season: NaN, episode: 2 },
            { season: 1, episode: Infinity },
            null,
            undefined,
        ]);
        expect(groups).toEqual([{ season: 1, episodes: [1] }]);
    });

    it('an empty list groups to nothing (the confirm cannot offer a send)', () => {
        expect(groupEpisodesBySeason([])).toEqual([]);
        expect(countEpisodeGroups([])).toBe(0);
    });
});

/* ---------------- the series submit mapping ---------------- */

describe('submitSegmentSession with applyToSeries (Phase 3)', () => {
    const payload = {
        imdbID: 'tt0903747',
        season: 1,
        episode: 4,
        start: 85.4,
        end: 182.1,
        label: 'Intro',
        sourceDuration: 1420,
    };

    function stubFetch(response) {
        const calls = [];
        const fetchFn = async (url, init) => {
            calls.push({ url, body: JSON.parse(init.body) });
            return response;
        };
        return { fetchFn, calls };
    }
    const okResponse = (data) => ({ ok: true, status: 200, json: async () => data });

    it('sends applyToSeries true, and only when asked', async () => {
        const { fetchFn, calls } = stubFetch(
            okResponse({ success: true, segment: { start: 85.4, end: 182.1, label: 'Intro' } }),
        );
        const res = await submitSegmentSession({ ...payload, applyToSeries: true }, fetchFn);
        expect(calls).toHaveLength(1);
        expect(calls[0].url).toBe('https://introhater.com/api/submit');
        expect(calls[0].body.applyToSeries).toBe(true);
        expect(calls[0].body).toMatchObject({ imdbID: 'tt0903747', season: 1, episode: 4, label: 'Intro' });
        expect(res.kind).toBe('stored');
    });

    it('a plain episode submit never carries the series flag', async () => {
        const { fetchFn, calls } = stubFetch(
            okResponse({ success: true, segment: { start: 85.4, end: 182.1, label: 'Intro' } }),
        );
        await submitSegmentSession(payload, fetchFn);
        expect('applyToSeries' in calls[0].body).toBe(false);
    });

    it('maps the door’s duplicate answer for a series timing already on file', async () => {
        const { fetchFn } = stubFetch(okResponse({ success: true, duplicate: true, segment: null }));
        const res = await submitSegmentSession({ ...payload, applyToSeries: true }, fetchFn);
        expect(res).toEqual({ kind: 'duplicate' });
    });

    it('maps a validation answer with the server’s own message', async () => {
        const { fetchFn } = stubFetch({
            ok: false,
            status: 400,
            json: async () => ({ success: false, error: 'Those times don’t work.' }),
        });
        const res = await submitSegmentSession({ ...payload, applyToSeries: true }, fetchFn);
        expect(res).toEqual({ kind: 'invalid', error: 'Those times don’t work.' });
    });
});

/* ---------------- wiring pins ---------------- */

describe('Phase 3 wiring pins', () => {
    const read = (rel) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8');
    const dock = read('../../web/src/player/components/MarkDock.tsx');
    const app = read('../../web/src/player/App.tsx');
    const settings = read('../../web/src/player/components/SettingsPanel.tsx');
    const css = read('../../web/src/player/player.css');

    it('the dock routes its capture pulse through the shared gate, not a private buzz', () => {
        expect(dock).toContain('markBuzz(10)');
        expect(dock).not.toContain('navigator.vibrate');
    });

    it('the submit success pulse goes through the gate too', () => {
        expect(app).toContain('markBuzz([15, 40, 15])');
        expect(app).not.toContain('navigator.vibrate');
    });

    it('the settings surface carries the toggle, defaulting from the saved settings', () => {
        expect(settings).toContain('Vibrate when marking a timing');
        expect(settings).toContain('onHaptics');
        expect(app).toContain('setMarkHapticsEnabled(settings.haptics)');
        expect(app).toContain('setMarkHapticsEnabled(on)');
    });

    it('series apply is confirmed in a sheet that names the episodes, and sends the existing door shape', () => {
        expect(dock).toContain('SeriesApplyDock');
        expect(dock).toContain('This timing fits the whole series');
        expect(dock).toContain('Apply to the whole series');
        expect(dock).toContain('counts for every episode listed');
        expect(app).toContain('applyToSeries: true');
        expect(app).toContain('groupEpisodesBySeason(show.episodes)');
    });

    it('the series action lives on the yours-pending row only', () => {
        expect(app).toContain('className="seriesApplyBtn"');
        expect(css).toContain('.seriesApplyBtn');
    });

    it('the shortcut help overlay ships with the sheet', () => {
        expect(dock).toContain('Keys while marking');
        expect(dock).toContain("k === '?'");
        expect(css).toContain('.markHelp');
    });
});
