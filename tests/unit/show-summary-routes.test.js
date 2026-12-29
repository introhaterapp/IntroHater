// Segment summaries at the routes: when a completed summary
// exists, the episodes route builds its payload from it and
// never pays the live-rows aggregation, and the season route
// enumerates its store episodes from it. Without one, both
// routes keep the live reads and kick off the build. The fold
// utils are the real ones; only the services are mocked (the
// player-v2-api pattern).

const express = require('express');
const request = require('supertest');

jest.mock('../../src/services/apiKey', () => ({
    validateApiKey: jest.fn(),
    trackUsage: jest.fn().mockResolvedValue(undefined)
}));

const mockSkipService = {
    getSegmentsWithFallback: jest.fn().mockResolvedValue([]),
    getSegments: jest.fn().mockResolvedValue([]),
    addSkipSegment: jest.fn().mockResolvedValue(null),
    getSegmentCount: jest.fn().mockResolvedValue(0),
    getSegmentsForShow: jest.fn().mockResolvedValue([]),
    getSegmentsForShowWithTimes: jest.fn().mockResolvedValue([]),
    getShowSegmentRows: jest.fn().mockResolvedValue([]),
    getSeasonStoreEpisodes: jest.fn().mockResolvedValue([]),
    getSeasonSegmentsBatched: jest.fn().mockResolvedValue(null),
    getShowSegmentSummary: jest.fn().mockResolvedValue(null),
    buildShowSegmentSummary: jest.fn().mockResolvedValue(null),
    getShowCoverage: jest.fn().mockResolvedValue({ episodesWithSkips: 0, episodesTracked: 0, seasonsCovered: 0 }),
    getReviewQueue: jest.fn().mockResolvedValue([]),
    getReviewGroups: jest.fn().mockResolvedValue([]),
    getCurrentSegment: jest.fn().mockResolvedValue(null),
    voteSegment: jest.fn().mockResolvedValue(null)
};
jest.mock('../../src/services/skip-service', () => mockSkipService);

const mockCatalogService = {
    getShowByImdbId: jest.fn().mockResolvedValue(null),
    getShowMetaByImdbId: jest.fn().mockResolvedValue(null),
    getShowSeasonByImdbId: jest.fn().mockResolvedValue(null),
    searchCatalogTitles: jest.fn().mockResolvedValue([])
};
jest.mock('../../src/services/catalog', () => mockCatalogService);

const mockDurationObs = {
    recordObservation: jest.fn(),
    getMedianDuration: jest.fn().mockResolvedValue(null),
    getMedianDurations: jest.fn().mockResolvedValue(new Map())
};
jest.mock('../../src/services/duration-observations', () => mockDurationObs);

const apiKeyService = require('../../src/services/apiKey');
const v1Router = require('../../src/routes/v1');

const app = express();
app.use(express.json());
app.use('/api/v1', v1Router);

const SHOW = {
    imdbId: 'tt0000001',
    title: 'Summary Show',
    year: '2020',
    type: 'series',
    totalSegments: 2,
    episodes: {
        '1:1': { season: 1, episode: 1, count: 1, segments: [] },
        '1:2': { season: 1, episode: 2, count: 0, segments: [] }
    }
};

const SUMMARY = {
    imdbId: 'tt0000001',
    complete: true,
    hasSeriesSkip: false,
    episodes: {
        '1:1': { Intro: { verified: true, community: false, serving: { start: 12, end: 105, votes: 5 } } },
        '1:2': { Recap: { verified: false, community: true } }
    }
};

beforeEach(() => {
    jest.clearAllMocks();
    process.env.PUBLIC_READ_ENABLED = 'true';
    apiKeyService.validateApiKey.mockResolvedValue(null);
    mockCatalogService.getShowByImdbId.mockResolvedValue(SHOW);
    mockCatalogService.getShowMetaByImdbId.mockResolvedValue(SHOW);
    mockCatalogService.getShowSeasonByImdbId.mockResolvedValue(SHOW);
    mockSkipService.getShowSegmentSummary.mockResolvedValue(null);
    mockSkipService.buildShowSegmentSummary.mockResolvedValue(null);
    mockSkipService.getShowSegmentRows.mockResolvedValue([]);
    mockSkipService.getSeasonStoreEpisodes.mockResolvedValue([]);
    mockSkipService.getSeasonSegmentsBatched.mockResolvedValue(null);
    mockSkipService.getSegments.mockResolvedValue([]);
    mockDurationObs.getMedianDurations.mockResolvedValue(new Map());
});

afterEach(() => {
    delete process.env.PUBLIC_READ_ENABLED;
});

describe('episodes route and segment summaries', () => {
    it('builds the payload from the summary and never reads the live rows', async () => {
        mockSkipService.getShowSegmentSummary.mockResolvedValue(SUMMARY);
        const res = await request(app).get('/api/v1/shows/tt0000001/episodes');
        expect(res.statusCode).toBe(200);
        expect(mockCatalogService.getShowMetaByImdbId).toHaveBeenCalledWith('tt0000001');
        expect(mockSkipService.getShowSegmentRows).not.toHaveBeenCalled();
        const ep1 = res.body.episodes.find(e => e.episode === 1);
        expect(ep1.live).toEqual(['Intro']);
        expect(ep1.skipTimes).toEqual({ Intro: { start: 12, end: 105 } });
        const ep2 = res.body.episodes.find(e => e.episode === 2);
        expect(ep2.inReview).toEqual(['Recap']);
    });

    it('falls back to the live rows without a summary and triggers the build', async () => {
        mockSkipService.getShowSegmentRows.mockResolvedValue([
            { videoId: 'tt0000002:1:1', label: 'Intro', start: 12, end: 105, votes: 5, verified: true, source: 'theintrodb' }
        ]);
        mockCatalogService.getShowMetaByImdbId.mockResolvedValue({
            ...SHOW,
            imdbId: 'tt0000002',
            episodes: { '1:1': { season: 1, episode: 1, count: 1, segments: [] } }
        });
        const res = await request(app).get('/api/v1/shows/tt0000002/episodes');
        expect(res.statusCode).toBe(200);
        expect(mockSkipService.getShowSegmentRows).toHaveBeenCalledWith('tt0000002');
        expect(mockSkipService.buildShowSegmentSummary).toHaveBeenCalledWith('tt0000002');
        const ep1 = res.body.episodes.find(e => e.episode === 1);
        expect(ep1.live).toEqual(['Intro']);
        expect(ep1.skipTimes).toEqual({ Intro: { start: 12, end: 105 } });
    });
});

describe('season route and segment summaries', () => {
    beforeEach(() => {
        mockSkipService.getSegments.mockImplementation(async (videoId) => {
            if (videoId === 'tt0000001:1:1') {
                return [{ start: 12, end: 105, label: 'Intro', votes: 5, verified: true, source: 'theintrodb' }];
            }
            return [];
        });
    });

    it('enumerates store episodes from the summary and skips the store scan', async () => {
        mockSkipService.getShowSegmentSummary.mockResolvedValue(SUMMARY);
        const res = await request(app).get('/api/v1/segments/tt0000001/1');
        expect(res.statusCode).toBe(200);
        expect(mockSkipService.getSeasonStoreEpisodes).not.toHaveBeenCalled();
        expect(Object.keys(res.body.episodes)).toEqual(['1']);
        expect(res.body.episodes['1'].Intro).toHaveLength(1);
    });

    it('enumerates catalog episodes from the season slice, never the full doc', async () => {
        mockSkipService.getShowSegmentSummary.mockResolvedValue(SUMMARY);
        const res = await request(app).get('/api/v1/segments/tt0000001/1');
        expect(res.statusCode).toBe(200);
        expect(mockCatalogService.getShowSeasonByImdbId).toHaveBeenCalledWith('tt0000001', 1);
        expect(mockCatalogService.getShowByImdbId).not.toHaveBeenCalled();
    });

    it('serves the same body from a sliced doc as from the full doc', async () => {
        // The slice returns only the requested season's entries;
        // the full doc also carries season 2. The season 1
        // response must be identical either way.
        mockSkipService.getShowSegmentSummary.mockResolvedValue(SUMMARY);
        mockCatalogService.getShowSeasonByImdbId.mockResolvedValue({
            ...SHOW,
            episodes: { '1:1': SHOW.episodes['1:1'], '1:2': SHOW.episodes['1:2'] }
        });
        const sliced = await request(app).get('/api/v1/segments/tt0000001/1');
        mockCatalogService.getShowSeasonByImdbId.mockResolvedValue({
            ...SHOW,
            episodes: { ...SHOW.episodes, '2:1': { season: 2, episode: 1, count: 1, segments: [] } }
        });
        const full = await request(app).get('/api/v1/segments/tt0000001/1');
        expect(sliced.statusCode).toBe(200);
        expect(full.statusCode).toBe(200);
        expect(full.body).toEqual(sliced.body);
    });

    it('keeps the live store scan for shows with series-wide skips', async () => {
        mockSkipService.getShowSegmentSummary.mockResolvedValue({ ...SUMMARY, hasSeriesSkip: true });
        mockSkipService.getSeasonStoreEpisodes.mockResolvedValue([1]);
        const res = await request(app).get('/api/v1/segments/tt0000001/1');
        expect(res.statusCode).toBe(200);
        expect(mockSkipService.getSeasonStoreEpisodes).toHaveBeenCalledWith('tt0000001', 1);
    });

    it('keeps the live store scan without a summary and triggers the build', async () => {
        mockSkipService.getSeasonStoreEpisodes.mockResolvedValue([1]);
        const res = await request(app).get('/api/v1/segments/tt0000001/1');
        expect(res.statusCode).toBe(200);
        expect(mockSkipService.getSeasonStoreEpisodes).toHaveBeenCalledWith('tt0000001', 1);
        expect(mockSkipService.buildShowSegmentSummary).toHaveBeenCalledWith('tt0000001');
    });
});

describe('season route and the batched read', () => {
    it.each([[3, false], [1101, false], [501, true]])(
        'preserves response bytes across %i episodes with series skips %s',
        async (count, hasSeriesSkip) => {
            const imdbId = SHOW.imdbId;
            const episodes = {};
            const keys = {};
            const rows = new Map();
            const medians = new Map();
            for (let ep = 1; ep <= count; ep++) {
                const videoId = `${imdbId}:1:${ep}`;
                keys[`1:${ep}`] = { Intro: { verified: true } };
                const label = hasSeriesSkip && ep % 2 ? 'Recap' : 'Intro';
                const segment = { videoId, start: 0, end: ep, label, sourceDuration: 1400 };
                rows.set(ep, [{ ...segment, source: 'user', contributors: [] }]);
                if (ep % 2) medians.set(videoId, 1401);
                episodes[ep] = { [label]: [{
                    ...segment, referenceDuration: 1400, durationObservations: ep % 2 ? 1401 : null
                }] };
            }
            mockSkipService.getShowSegmentSummary.mockResolvedValue({ hasSeriesSkip, episodes: keys });
            mockSkipService.getSeasonStoreEpisodes.mockResolvedValue([...rows.keys()].reverse());
            mockSkipService.getSeasonSegmentsBatched.mockResolvedValue(rows);
            mockDurationObs.getMedianDurations.mockResolvedValue(medians);
            const res = await request(app).get(`/api/v1/segments/${imdbId}/1`);
            expect(res.text).toBe(JSON.stringify({ imdbId, season: 1, episodes }));
            expect(mockSkipService.getSeasonSegmentsBatched.mock.calls[0][2]).toEqual([...rows.keys()]);
            expect(mockSkipService.getSeasonStoreEpisodes).toHaveBeenCalledTimes(hasSeriesSkip ? 1 : 0);
        }
    );

    beforeEach(() => {
        mockSkipService.getShowSegmentSummary.mockResolvedValue(SUMMARY);
        mockSkipService.getSegments.mockImplementation(async (videoId) => {
            if (videoId === 'tt0000001:1:1') {
                return [{ start: 12, end: 105, label: 'Intro', votes: 5, verified: true, source: 'theintrodb' }];
            }
            return [];
        });
    });

    it('serves from the batched read when it vouches for the season and never fans out', async () => {
        mockSkipService.getSeasonSegmentsBatched.mockResolvedValue(new Map([
            [1, [{ start: 12, end: 105, label: 'Intro', votes: 5, verified: true, source: 'theintrodb', sourceDuration: 1500 }]]
        ]));
        const res = await request(app).get('/api/v1/segments/tt0000001/1');
        expect(res.statusCode).toBe(200);
        expect(mockSkipService.getSegments).not.toHaveBeenCalled();
        expect(Object.keys(res.body.episodes)).toEqual(['1']);
        const seg = res.body.episodes['1'].Intro[0];
        expect(seg).toMatchObject({ start: 12, end: 105, referenceDuration: 1500 });
        expect(seg).not.toHaveProperty('source');
    });

    it('hands the batch the candidate episodes and the slice the enumeration read', async () => {
        mockSkipService.getSeasonSegmentsBatched.mockResolvedValue(new Map());
        await request(app).get('/api/v1/segments/tt0000001/1');
        expect(mockSkipService.getSeasonSegmentsBatched).toHaveBeenCalledWith('tt0000001', 1, [1, 2], SHOW);
    });

    it('falls back to the per-episode fan-out when the batch returns null', async () => {
        mockSkipService.getSeasonSegmentsBatched.mockResolvedValue(null);
        const res = await request(app).get('/api/v1/segments/tt0000001/1');
        expect(res.statusCode).toBe(200);
        expect(mockSkipService.getSegments).toHaveBeenCalledWith('tt0000001:1:1');
        expect(res.body.episodes['1'].Intro).toHaveLength(1);
    });
});
