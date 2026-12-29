// Batched season read (skipService.getSeasonSegmentsBatched):
// the season route's per-episode fan-out replaced by one range
// read plus getSegments' own per-episode computation run in
// memory. These tests pin the equivalence that matters: the
// bake still wins over the store when it holds segments,
// series-wide skips join only the store path, the consensus
// gate (verified pick, lone-unverified coverage, rival
// unverified clusters serving nothing) behaves exactly as the
// per-episode read behaves, visibility filters apply, and any
// batch that cannot vouch for the season returns null so the
// route falls back to the fan-out. Repositories are mocked (the
// show-summary-service pattern); the serve/merge pipeline is
// the real one. Each test uses its own show id because the
// read cache is module state and must not leak between tests.

jest.mock('axios');
jest.mock('../../src/repositories/skip.repository', () => ({
    ensureInit: jest.fn().mockResolvedValue(),
    findByFullId: jest.fn().mockResolvedValue(null),
    findBySeriesId: jest.fn().mockResolvedValue([]),
    getShowSegmentRows: jest.fn().mockResolvedValue([]),
    getEpisodeDocs: jest.fn().mockResolvedValue([]),
    getRecentSegments: jest.fn().mockResolvedValue([]),
    getContributorBreakdown: jest.fn().mockResolvedValue([]),
    getGlobalStats: jest.fn().mockResolvedValue([{ total: 0 }]),
    addSegment: jest.fn().mockResolvedValue({}),
    updateSegments: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    findOne: jest.fn().mockResolvedValue(null),
    find: jest.fn().mockResolvedValue([])
}));
jest.mock('../../src/repositories/segment-summary.repository', () => ({
    findByImdbId: jest.fn().mockResolvedValue(null),
    upsertSummary: jest.fn().mockResolvedValue({}),
    setEpisode: jest.fn().mockResolvedValue({ matchedCount: 1 }),
    setSeriesSkip: jest.fn().mockResolvedValue({ matchedCount: 1 })
}));
jest.mock('../../src/repositories/cache.repository', () => ({
    ensureInit: jest.fn().mockResolvedValue(),
    getCache: jest.fn().mockResolvedValue(null),
    getCacheEntry: jest.fn().mockResolvedValue(null),
    setCache: jest.fn().mockResolvedValue(),
    getCacheSync: jest.fn().mockReturnValue(null)
}));
jest.mock('../../src/services/ws-ticker', () => ({
    broadcast: jest.fn(),
    init: jest.fn(),
    getConnectionCount: jest.fn().mockReturnValue(0),
    close: jest.fn()
}));
jest.mock('../../src/services/catalog', () => ({
    registerShow: jest.fn().mockResolvedValue(),
    bakeShowSegments: jest.fn().mockResolvedValue(),
    getShowByImdbId: jest.fn().mockResolvedValue(null),
    getShowSeasonByImdbId: jest.fn().mockResolvedValue(null),
    fetchMetadata: jest.fn().mockResolvedValue(null)
}));

const skipService = require('../../src/services/skip-service');
const skipRepository = require('../../src/repositories/skip.repository');
const catalogService = require('../../src/services/catalog');

const BAKE_INTRO = { start: 10.4, end: 100.6, label: 'Intro', votes: 5, verified: true, source: 'theintrodb', sourceDuration: 1400 };
const STORE_INTRO = { start: 5, end: 95, label: 'Intro', votes: 1, verified: true, source: 'user' };
const SERIES_SKIP = { start: 0, end: 30, label: 'Intro', votes: 0, verified: false, source: 'user', seriesSkip: true };
const BARE_OTHER = { start: 0, end: 60, label: 'Recap', votes: 9, verified: true, source: 'user' };

// One show's world: episode 1 covered by the bake, episode 2
// only in the store, a bare doc carrying one series-wide skip
// (plus a non-seriesSkip segment that must never join an
// episode read).
function makeWorld(id) {
    const slice = {
        imdbId: id,
        episodes: {
            '1:1': { season: 1, episode: 1, count: 1, segments: [BAKE_INTRO] },
            '1:2': { season: 1, episode: 2, count: 0 }
        }
    };
    const fullDoc = {
        imdbId: id,
        episodes: {
            ...slice.episodes,
            '2:1': { season: 2, episode: 1, count: 1, segments: [{ start: 1, end: 90, label: 'Intro', votes: 1, verified: true, source: 'user' }] }
        }
    };
    const seriesDoc = { fullId: id, segments: [SERIES_SKIP, BARE_OTHER] };
    const docs = [
        { fullId: `${id}:1:1`, segments: [{ start: 200, end: 290, label: 'Intro', votes: 2, verified: true, source: 'user' }] },
        { fullId: `${id}:1:2`, segments: [STORE_INTRO] }
    ];
    return { slice, fullDoc, seriesDoc, docs };
}

function mockWorld(id, world) {
    skipRepository.getEpisodeDocs.mockImplementation(async (fullIds) =>
        world.docs.filter(d => (fullIds || []).includes(d.fullId)));
    skipRepository.findByFullId.mockImplementation(async (fullId) => {
        if (fullId === id) return world.seriesDoc;
        return world.docs.find(d => d.fullId === fullId) || null;
    });
    catalogService.getShowByImdbId.mockImplementation(async (imdbId) =>
        imdbId === id ? world.fullDoc : null);
    catalogService.getShowSeasonByImdbId.mockImplementation(async (imdbId) =>
        imdbId === id ? world.slice : null);
}

describe('getSeasonSegmentsBatched', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    afterEach(() => {
        delete process.env.MODERATION_V2;
        delete process.env.MERGE_V2;
        delete process.env.SOFT_DELETE_V2;
        delete process.env.VALIDATION_V2;
    });

    it('serves the bake when it holds segments, ignoring the store doc and the series skips', async () => {
        const id = 'tt0000011';
        const world = makeWorld(id);
        mockWorld(id, world);
        const out = await skipService.getSeasonSegmentsBatched(id, 1, [1], world.slice);
        expect(out).not.toBeNull();
        expect(out.get(1)).toEqual([
            { ...BAKE_INTRO, start: 10, end: 101, videoId: `${id}:1:1` }
        ]);
    });

    it('serves the store doc plus series-wide skips for an episode the bake does not cover', async () => {
        const id = 'tt0000012';
        const world = makeWorld(id);
        mockWorld(id, world);
        const out = await skipService.getSeasonSegmentsBatched(id, 1, [2], world.slice);
        expect(out).not.toBeNull();
        const served = out.get(2);
        // The series skip (0-30) overlaps the stored intro
        // (5-95); the legacy merge fuses them, and the bare
        // doc's non-seriesSkip segment never joins.
        expect(served).toHaveLength(1);
        expect(served[0]).toMatchObject({ start: 0, end: 95, label: 'Intro', videoId: `${id}:1:2` });
        expect(served.some(s => s.label === 'Recap')).toBe(false);
    });

    it('matches getSegments episode for episode on a mixed season', async () => {
        const id = 'tt0000013';
        const world = makeWorld(id);
        mockWorld(id, world);
        const batched = await skipService.getSeasonSegmentsBatched(id, 1, [1, 2], world.slice);
        expect(batched).not.toBeNull();
        // Expire the read cache so getSegments recomputes from
        // the same mocked sources instead of reading back what
        // the batch just cached.
        const realNow = Date.now;
        const spy = jest.spyOn(Date, 'now').mockReturnValue(realNow() + 61000);
        try {
            for (const ep of [1, 2]) {
                const expected = await skipService.getSegments(`${id}:1:${ep}`);
                expect(batched.get(ep)).toEqual(expected);
            }
        } finally {
            spy.mockRestore();
        }
    });

    it('leaves the computed episodes in the read cache for warm per-episode reads', async () => {
        const id = 'tt0000014';
        const world = makeWorld(id);
        mockWorld(id, world);
        const batched = await skipService.getSeasonSegmentsBatched(id, 1, [2], world.slice);
        skipRepository.findByFullId.mockClear();
        const warm = await skipService.getSegments(`${id}:1:2`);
        expect(warm).toEqual(batched.get(2));
        // No further store reads at all: the batch's cache
        // entry served the warm read.
        expect(skipRepository.findByFullId).not.toHaveBeenCalled();
    });

    it('returns null when the season holds no raw segment anywhere, so the route falls back', async () => {
        const id = 'tt0000015';
        skipRepository.getEpisodeDocs.mockResolvedValue([]);
        skipRepository.findByFullId.mockResolvedValue(null);
        const out = await skipService.getSeasonSegmentsBatched(id, 1, [9], { imdbId: id, episodes: {} });
        expect(out).toBeNull();
    });

    it('returns null when the batched store read fails', async () => {
        const id = 'tt0000016';
        const world = makeWorld(id);
        mockWorld(id, world);
        skipRepository.getEpisodeDocs.mockRejectedValue(new Error('atlas down'));
        const out = await skipService.getSeasonSegmentsBatched(id, 1, [1, 2], world.slice);
        expect(out).toBeNull();
    });

    it('returns null when its own slice fetch fails and no slice was handed in', async () => {
        const id = 'tt0000021';
        const world = makeWorld(id);
        mockWorld(id, world);
        catalogService.getShowSeasonByImdbId.mockRejectedValue(new Error('catalog down'));
        const out = await skipService.getSeasonSegmentsBatched(id, 1, [1, 2], undefined);
        expect(out).toBeNull();
    });

    it('fetches store docs only for the episodes the bake does not cover', async () => {
        const id = 'tt0000022';
        const world = makeWorld(id);
        mockWorld(id, world);
        const out = await skipService.getSeasonSegmentsBatched(id, 1, [1, 2], world.slice);
        expect(out).not.toBeNull();
        // Episode 1 is bake-covered: the fan-out would never
        // read its stored doc, so the batch must not either.
        expect(skipRepository.getEpisodeDocs).toHaveBeenCalledTimes(1);
        expect(skipRepository.getEpisodeDocs).toHaveBeenCalledWith([`${id}:1:2`]);
    });

    it('applies the visibility gate to stored segments', async () => {
        process.env.MODERATION_V2 = 'true';
        process.env.SOFT_DELETE_V2 = 'true';
        process.env.VALIDATION_V2 = 'true';
        const id = 'tt0000017';
        const clean = { start: 5, end: 95, label: 'Intro', votes: 1, verified: true, source: 'user' };
        skipRepository.getEpisodeDocs.mockResolvedValue([{
            fullId: `${id}:1:3`,
            segments: [
                clean,
                { start: 100, end: 190, label: 'Intro', votes: 1, verified: true, source: 'user', held: true },
                { start: 200, end: 290, label: 'Intro', votes: 1, verified: true, source: 'user', deletedAt: '2026-01-01T00:00:00.000Z' },
                { start: 300, end: 390, label: 'Intro', votes: 1, verified: true, source: 'user', quarantined: true },
                { start: 400, end: 490, label: 'Intro', votes: 1, verified: true, source: 'user', heldSeries: true }
            ]
        }]);
        skipRepository.findByFullId.mockResolvedValue(null);
        const out = await skipService.getSeasonSegmentsBatched(id, 1, [3], { imdbId: id, episodes: {} });
        expect(out).not.toBeNull();
        expect(out.get(3)).toEqual([{ ...clean, videoId: `${id}:1:3` }]);
    });

    describe('under Moderation V2 consensus', () => {
        beforeEach(() => {
            process.env.MODERATION_V2 = 'true';
            process.env.MERGE_V2 = 'true';
        });

        it('serves a lone unverified segment when no other cluster exists for the label', async () => {
            const id = 'tt0000018';
            const lone = { start: 20, end: 110, label: 'Intro', votes: 0, verified: false, source: 'user' };
            skipRepository.getEpisodeDocs.mockResolvedValue([{ fullId: `${id}:1:4`, segments: [lone] }]);
            skipRepository.findByFullId.mockResolvedValue(null);
            const out = await skipService.getSeasonSegmentsBatched(id, 1, [4], { imdbId: id, episodes: {} });
            expect(out).not.toBeNull();
            expect(out.get(4)).toEqual([{ ...lone, videoId: `${id}:1:4` }]);
        });

        it('serves nothing for a label split between rival unverified clusters', async () => {
            const id = 'tt0000019';
            skipRepository.getEpisodeDocs.mockResolvedValue([{
                fullId: `${id}:1:5`,
                segments: [
                    { start: 20, end: 110, label: 'Intro', votes: 0, verified: false, source: 'user' },
                    { start: 300, end: 390, label: 'Intro', votes: 0, verified: false, source: 'device' }
                ]
            }]);
            skipRepository.findByFullId.mockResolvedValue(null);
            const out = await skipService.getSeasonSegmentsBatched(id, 1, [5], { imdbId: id, episodes: {} });
            expect(out).not.toBeNull();
            expect(out.get(5)).toEqual([]);
        });

        it('serves only the verified cluster when an unverified rival exists', async () => {
            const id = 'tt0000020';
            const verified = { start: 500, end: 590, label: 'Intro', votes: 3, verified: true, source: 'theintrodb' };
            skipRepository.getEpisodeDocs.mockResolvedValue([{
                fullId: `${id}:1:6`,
                segments: [
                    { start: 20, end: 110, label: 'Intro', votes: 0, verified: false, source: 'user' },
                    verified
                ]
            }]);
            skipRepository.findByFullId.mockResolvedValue(null);
            const out = await skipService.getSeasonSegmentsBatched(id, 1, [6], { imdbId: id, episodes: {} });
            expect(out).not.toBeNull();
            expect(out.get(6)).toEqual([{ ...verified, videoId: `${id}:1:6` }]);
        });
    });
});
