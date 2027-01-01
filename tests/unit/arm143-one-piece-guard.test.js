// arm143 (audit C1 + C15): the two code fixes that ride along with
// the live-action One Piece data repair.
//
// C1 guard: getMalId's MAL mapping gains a premiere-year check.
// The 2023 live-action One Piece carries the anime's exact title,
// so the title-exact and Animation-genre checks cannot separate
// the two works; in January 2026 the mapping attached MAL 21 (the
// 1999 anime) to tt11737520 and the anime's episode grid was
// written under the live-action show's ID. A candidate from a
// different era is refused. These tests pin the pure helper the
// mapping consults, plus the title gate's unchanged behaviour.
//
// C15: legacy /api/search provider-leg hits are stamped with the
// catalog's own inCatalog answer, so a carried show no longer
// arrives flagless on this one surface while a sibling hit reads
// inCatalog: true.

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
jest.mock('../../src/middleware/debridAuth', () => ({
    verifyDebridKey: jest.fn(),
    getProvider: jest.fn(() => ({ name: 'Real-Debrid' })),
    requireDebridAuth: (req, res, next) => next(),
    sessionOrDebridAuth: (req, res, next) => next()
}));
jest.mock('../../src/services/scraper-health', () => ({ getStatus: jest.fn(() => ({})) }));
jest.mock('../../src/config/swagger-config', () => ({}));
jest.mock('../../src/routes/stats', () => require('express').Router());
jest.mock('../../src/routes/moderation', () => require('express').Router());
jest.mock('../../src/routes/submissions', () => require('express').Router());

const CARRIED = {
    tt0388629: { imdbId: 'tt0388629', title: 'One Piece', year: '1999–', type: 'series', episodes: { '1:1': { count: 1 } } },
    tt11737520: { imdbId: 'tt11737520', title: 'One Piece', year: '2023–', type: 'series', episodes: { '1:1': { count: 1 } } }
};
const mockCatalog = {
    getShowByTitle: jest.fn(async () => CARRIED.tt0388629),
    getShowByImdbId: jest.fn(async (id) => CARRIED[id] || null),
    resolveProviderQueryToImdbIds: jest.fn().mockResolvedValue(null),
    resolveUniverseShowByProviderQuery: jest.fn().mockResolvedValue(null),
    rankByTitleQuery: require('../../src/utils/title-rank').rankByTitleQuery
};
jest.mock('../../src/services/catalog', () => mockCatalog);

const mockProvider = {
    searchWithProvider: jest.fn(async () => ({
        Search: [
            { Title: 'One Piece', Year: '1999–', Type: 'series', Poster: 'N/A', imdbID: 'tt0388629' },
            { Title: 'One Piece', Year: '2023–', Type: 'series', Poster: 'N/A', imdbID: 'tt11737520' },
            { Title: 'One Piece Fan Letter', Year: '2024', Type: 'movie', Poster: 'N/A', imdbID: 'tt33998607' }
        ]
    })),
    fetchMetadataFromProvider: jest.fn()
};
jest.mock('../../src/utils/data-provider', () => mockProvider);

const skipService = require('../../src/services/skip-service');

describe('arm143 MAL mapping year guard (audit C1)', () => {
    const animeOnePiece = { mal_id: 21, title: 'One Piece', year: 1999, aired: { from: '1999-10-20T00:00:00+00:00' } };

    it('refuses the 1999 anime for the 2023 live-action show (the incident)', () => {
        expect(skipService.malMatchYearConsistent('2023–', animeOnePiece)).toBe(false);
    });

    it('still accepts the 1999 anime for the 1999 anime itself', () => {
        expect(skipService.malMatchYearConsistent('1999–', animeOnePiece)).toBe(true);
    });

    it('accepts a same-era candidate whose year only rides on aired.from', () => {
        const entry = { mal_id: 1, title: 'Some Show', year: null, aired: { from: '2023-08-31T00:00:00+00:00' } };
        expect(skipService.malMatchYearConsistent('2023–', entry)).toBe(true);
    });

    it('accepts a small gap (season-boundary noise)', () => {
        expect(skipService.malMatchYearConsistent('2020–2022', { year: 2019 })).toBe(true);
        expect(skipService.malMatchYearConsistent('2020–', { year: 2022 })).toBe(true);
    });

    it('refuses a gap beyond the tolerance', () => {
        expect(skipService.malMatchYearConsistent('2020–', { year: 2016 })).toBe(false);
    });

    it('never refuses on unknown years', () => {
        expect(skipService.malMatchYearConsistent(null, animeOnePiece)).toBe(true);
        expect(skipService.malMatchYearConsistent('2023–', { mal_id: 21 })).toBe(true);
        expect(skipService.malMatchYearConsistent(undefined, null)).toBe(true);
    });

    it('the title gate still finds the same-titled entry; the year gate is what refuses it', () => {
        const jikan = { data: [animeOnePiece] };
        const match = skipService.findMalMatch(jikan, 'One Piece');
        expect(match && match.mal_id).toBe(21);
        expect(skipService.malMatchYearConsistent('2023–', match)).toBe(false);
        expect(skipService.malMatchYearConsistent('1999–', match)).toBe(true);
    });
});

describe('arm143 legacy /api/search inCatalog stamping (audit C15)', () => {
    const express = require('express');
    const request = require('supertest');
    const apiRouter = require('../../src/routes/api');
    const app = express();
    app.use(express.json());
    app.use('/api', apiRouter);

    it('stamps provider hits with the catalog answer: carried true, not carried false', async () => {
        const res = await request(app).get('/api/search').query({ q: 'One Piece' });
        expect(res.status).toBe(200);
        const byId = {};
        for (const item of res.body.Search) byId[item.imdbID] = item;
        // The local-leg hit keeps its catalog stamp.
        expect(byId.tt0388629.inCatalog).toBe(true);
        // The provider-leg hit for the carried live-action show now
        // agrees with every other surface instead of arriving bare.
        expect(byId.tt11737520.inCatalog).toBe(true);
        // A provider hit the catalog does not carry is explicit too.
        expect(byId.tt33998607.inCatalog).toBe(false);
    });
});
