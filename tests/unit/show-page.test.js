// Show identity resolution (arm110): the /show/<id> pages and
// /api/v1/universe/<id> share one resolver. The contract under
// test (see src/services/show-page.js): the arm109 map gets
// first say for provider forms, the universe fills the other
// IDs and the title/year, the catalog decides "carried" and its
// stored facts win, and a show no source knows is notfound.

jest.mock('../../src/services/catalog', () => ({
    getShowMetaByImdbId: jest.fn()
}));
jest.mock('../../src/services/skip-service', () => ({
    getShowSegmentSummary: jest.fn()
}));
jest.mock('../../src/services/external-id-map', () => ({
    resolveReadId: jest.fn()
}));
jest.mock('../../src/services/show-universe', () => ({
    getByImdb: jest.fn(),
    getByTmdb: jest.fn(),
    getByTvdb: jest.fn(),
    ensureFresh: jest.fn(async () => false)
}));

const catalogService = require('../../src/services/catalog');
const skipService = require('../../src/services/skip-service');
const externalIdMap = require('../../src/services/external-id-map');
const showUniverse = require('../../src/services/show-universe');
const { resolveShowIdentity, parseShowId } = require('../../src/services/show-page');

const BB_RECORD = { imdbId: 'tt0903747', tmdbId: 1396, tvdbId: 81189, title: 'Breaking Bad', year: 2008 };
// arm116: the identity's counts come from the shared coverage
// derivation over the episode map (62 + 58 baked segments), NOT
// the stored totalSegments, which is deliberately stale here
// (999) to prove the derivation is what surfaces.
const BB_META = {
    imdbId: 'tt0903747',
    title: 'Breaking Bad',
    year: 2008,
    type: 'show',
    totalSegments: 999,
    episodes: { '1:1': { count: 62 }, '1:2': { count: 58 } }
};

beforeEach(() => {
    jest.clearAllMocks();
    externalIdMap.resolveReadId.mockImplementation(async (id) => id);
    showUniverse.getByImdb.mockReturnValue(null);
    showUniverse.getByTmdb.mockReturnValue(null);
    showUniverse.getByTvdb.mockReturnValue(null);
    catalogService.getShowMetaByImdbId.mockResolvedValue(null);
    skipService.getShowSegmentSummary.mockResolvedValue(null);
});

describe('parseShowId', () => {
    test('accepts the three ID forms and rejects junk', () => {
        expect(parseShowId('tt0903747')).toEqual({ imdbId: 'tt0903747', tmdbId: null, tvdbId: null });
        expect(parseShowId('tmdb:1396')).toEqual({ imdbId: null, tmdbId: 1396, tvdbId: null });
        expect(parseShowId('tvdb:81189')).toEqual({ imdbId: null, tmdbId: null, tvdbId: 81189 });
        expect(parseShowId('mal:52991')).toBeNull();
        expect(parseShowId('tt0903747:1:1')).toBeNull();
        expect(parseShowId('tmdb:0')).toBeNull();
        expect(parseShowId('')).toBeNull();
        expect(parseShowId(undefined)).toBeNull();
    });
});

describe('resolveShowIdentity', () => {
    test('a carried IMDb show resolves from the catalog, universe IDs attached', async () => {
        showUniverse.getByImdb.mockReturnValue(BB_RECORD);
        catalogService.getShowMetaByImdbId.mockResolvedValue(BB_META);
        const out = await resolveShowIdentity('tt0903747');
        expect(out.status).toBe('ok');
        expect(out).toMatchObject({
            canonicalId: 'tt0903747', imdbId: 'tt0903747', tmdbId: 1396, tvdbId: 81189,
            title: 'Breaking Bad', year: 2008, type: 'series', carried: true,
            totalSegments: 120, trackedEpisodes: 2
        });
    });

    test('a provider form translated by the arm109 map lands on the carried show', async () => {
        externalIdMap.resolveReadId.mockResolvedValue('tt0903747');
        showUniverse.getByImdb.mockReturnValue(BB_RECORD);
        catalogService.getShowMetaByImdbId.mockResolvedValue(BB_META);
        const out = await resolveShowIdentity('tmdb:1396');
        expect(out.status).toBe('ok');
        expect(out.canonicalId).toBe('tt0903747');
        expect(out.carried).toBe(true);
    });

    test('an unmapped provider form resolves through the universe record', async () => {
        showUniverse.getByTmdb.mockReturnValue({ imdbId: 'tt0000010', tmdbId: 424242, tvdbId: null, title: 'Universe Only', year: 1975 });
        const out = await resolveShowIdentity('tmdb:424242');
        expect(out.status).toBe('ok');
        expect(out).toMatchObject({
            canonicalId: 'tt0000010', imdbId: 'tt0000010', tmdbId: 424242,
            title: 'Universe Only', year: 1975, carried: false, totalSegments: 0
        });
    });

    test('a provider-only record keeps the provider ID as canonical', async () => {
        showUniverse.getByTvdb.mockReturnValue({ imdbId: null, tmdbId: null, tvdbId: 999001, title: 'Tvdb Only Show', year: 1999 });
        const out = await resolveShowIdentity('tvdb:999001');
        expect(out.status).toBe('ok');
        expect(out.canonicalId).toBe('tvdb:999001');
        expect(out.imdbId).toBeNull();
        expect(out.carried).toBe(false);
    });

    test('catalog facts win over the universe record', async () => {
        showUniverse.getByImdb.mockReturnValue({ ...BB_RECORD, title: 'Wikidata Title', year: 2007 });
        catalogService.getShowMetaByImdbId.mockResolvedValue(BB_META);
        const out = await resolveShowIdentity('tt0903747');
        expect(out.title).toBe('Breaking Bad');
        expect(out.year).toBe(2008);
    });

    test('a carried movie keeps its movie type', async () => {
        catalogService.getShowMetaByImdbId.mockResolvedValue({
            imdbId: 'tt0133093', title: 'The Matrix', year: 1999, type: 'movie', totalSegments: 2, episodes: {}
        });
        const out = await resolveShowIdentity('tt0133093');
        expect(out.type).toBe('movie');
        expect(out.carried).toBe(true);
    });

    test('a show no source knows is notfound and kicks the universe build', async () => {
        const out = await resolveShowIdentity('tt9999999');
        expect(out).toEqual({ status: 'notfound' });
        expect(showUniverse.ensureFresh).toHaveBeenCalled();
    });

    test('a malformed ID is invalid without touching any source', async () => {
        const out = await resolveShowIdentity('kitsu:123:1');
        expect(out).toEqual({ status: 'invalid' });
        expect(catalogService.getShowMetaByImdbId).not.toHaveBeenCalled();
    });
});
