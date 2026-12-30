// External ID map: the strict dataset build rules (Fribb anime
// dataset + Wikidata rows), the read-ID grammar, and IMDb
// translation for the public read endpoints.
//
// The contract under test (see src/services/external-id-map.js):
// a TMDB or TVDB ID translates only when the mapping evidence
// proves the IMDb show (and, for season entries, the season);
// everything else resolves to the ID unchanged, which is exactly
// the unknown-ID behavior the read routes have always had.

jest.mock('axios');
jest.mock('../../src/repositories/external-id-map.repository', () => ({
    findSeason: jest.fn(),
    findShows: jest.fn(),
    findSeasons: jest.fn(),
    getMeta: jest.fn(),
    countEntries: jest.fn(),
    replaceEntries: jest.fn(),
    findOurShowIds: jest.fn()
}));

let axios;

// Fribb rows modeled on the real dataset shape.
const FRIEREN = { type: 'TV', mal_id: 52991, anilist_id: 154587, imdb_id: ['tt22248376'], themoviedb_id: { tv: 209867 }, tvdb_id: 424536, season: { tvdb: 1, tmdb: 1 } };
const JJK_S1 = { type: 'TV', mal_id: 40748, imdb_id: ['tt12343534'], themoviedb_id: { tv: 95479 }, tvdb_id: 366524, season: { tvdb: 1, tmdb: 1 } };
const JJK_S2 = { type: 'TV', mal_id: 51009, imdb_id: ['tt12343534'], themoviedb_id: { tv: 95479 }, tvdb_id: 366524, season: { tvdb: 2, tmdb: 2 } };
const SPLIT_A = { type: 'TV', mal_id: 35760, imdb_id: ['tt2560140'], themoviedb_id: { tv: 85937 }, tvdb_id: 267440, season: { tvdb: 3, tmdb: 3 } };
const SPLIT_B = { type: 'TV', mal_id: 38524, imdb_id: ['tt2560140'], themoviedb_id: { tv: 85937 }, tvdb_id: 267440, season: { tvdb: 3, tmdb: 3 } };
const DISAGREE = { type: 'TV', mal_id: 999002, imdb_id: ['tt0000003'], themoviedb_id: { tv: 999002 }, tvdb_id: 999002, season: { tvdb: 1, tmdb: 2 } };
const MULTI_IMDB = { type: 'TV', mal_id: 999001, imdb_id: ['tt0000001', 'tt0000002'], themoviedb_id: { tv: 999001 }, tvdb_id: 999001, season: { tvdb: 1, tmdb: 1 } };
const ANIME_MOVIE = { type: 'MOVIE', mal_id: 999004, imdb_id: ['tt0000005'], themoviedb_id: { movie: 999004 } };

// Wikidata rows: Breaking Bad on both providers, a TMDB-only
// show, and a conflicting pair for one TMDB id.
const WD = [
    { provider: 'tmdb', mediaType: 'tv', externalId: 1396, imdbId: 'tt0903747' },
    { provider: 'tvdb', mediaType: 'tv', externalId: 81189, imdbId: 'tt0903747' },
    { provider: 'tmdb', mediaType: 'tv', externalId: 999100, imdbId: 'tt0000010' },
    { provider: 'tmdb', mediaType: 'movie', externalId: 999101, imdbId: 'tt0000011' },
    { provider: 'tmdb', mediaType: 'tv', externalId: 999102, imdbId: 'tt0000012' },
    { provider: 'tmdb', mediaType: 'tv', externalId: 999102, imdbId: 'tt0000013' }
];

const FRIBB = [FRIEREN, JJK_S1, JJK_S2, SPLIT_A, SPLIT_B, DISAGREE, MULTI_IMDB, ANIME_MOVIE];

let service;
let repository;

beforeEach(() => {
    jest.resetModules();
    axios = require('axios');
    repository = require('../../src/repositories/external-id-map.repository');
    repository.findSeason.mockResolvedValue(null);
    repository.findShows.mockResolvedValue([]);
    repository.findSeasons.mockResolvedValue([]);
    repository.getMeta.mockResolvedValue({ refreshedAt: new Date() });
    repository.countEntries.mockResolvedValue(100000);
    repository.replaceEntries.mockResolvedValue();
    // The build is intersected with the shows we carry: every
    // fixture IMDb ID counts as carried, plus the generated range
    // the refresh test pads with.
    repository.findOurShowIds.mockResolvedValue(new Set([
        'tt22248376', 'tt12343534', 'tt2560140', 'tt0903747', 'tt0000011',
        ...Array.from({ length: 6000 }, (_, i) => `tt${2000000 + i}`)
    ]));
    service = require('../../src/services/external-id-map');
    delete process.env.EXTERNAL_ID_LOOKUP;
});

function seedRepository(docs) {
    repository.findSeason.mockImplementation(async (provider, externalId, season) =>
        docs.find(d => d.provider === provider && d.externalId === externalId && d.kind === 'season' && d.providerSeason === season) || null);
    repository.findShows.mockImplementation(async (provider, externalId) =>
        docs.filter(d => d.provider === provider && d.externalId === externalId && d.kind === 'show'));
    repository.findSeasons.mockImplementation(async (provider, externalId) =>
        docs.filter(d => d.provider === provider && d.externalId === externalId && d.kind === 'season'));
}

describe('buildEntries (strict mapping rules)', () => {
    const built = () => service.buildEntries({ fribb: FRIBB, wikidata: WD });
    const show = (docs, provider, id, mt) => docs.find(d => d.kind === 'show' && d.provider === provider && d.externalId === id && d.mediaType === mt);
    const season = (docs, provider, id, s) => docs.find(d => d.kind === 'season' && d.provider === provider && d.externalId === id && d.providerSeason === s);

    it('maps a Wikidata show on both providers', () => {
        const docs = built();
        expect(show(docs, 'tmdb', 1396, 'tv')).toMatchObject({ imdbId: 'tt0903747', type: 'TV' });
        expect(show(docs, 'tvdb', 81189, 'tv')).toMatchObject({ imdbId: 'tt0903747', type: 'TV' });
    });

    it('drops a provider ID two Wikidata items claim for different shows', () => {
        expect(show(built(), 'tmdb', 999102, 'tv')).toBeUndefined();
    });

    it('maps Fribb per-season entries for both providers', () => {
        const docs = built();
        expect(season(docs, 'tmdb', 95479, 1)).toMatchObject({ imdbId: 'tt12343534', imdbSeason: 1 });
        expect(season(docs, 'tmdb', 95479, 2)).toMatchObject({ imdbId: 'tt12343534', imdbSeason: 2 });
        expect(season(docs, 'tvdb', 366524, 2)).toMatchObject({ imdbId: 'tt12343534', imdbSeason: 2 });
        expect(show(docs, 'tmdb', 95479, 'tv')).toMatchObject({ imdbId: 'tt12343534' });
    });

    it('drops split-part season claims that collide on one IMDb season', () => {
        const docs = built();
        expect(season(docs, 'tmdb', 85937, 3)).toBeUndefined();
        expect(season(docs, 'tvdb', 267440, 3)).toBeUndefined();
    });

    it('drops entries whose provider season assignments disagree', () => {
        const docs = built();
        expect(show(docs, 'tmdb', 999002, 'tv')).toBeUndefined();
        expect(season(docs, 'tvdb', 999002, 1)).toBeUndefined();
    });

    it('drops entries without exactly one IMDb ID', () => {
        const docs = built();
        expect(show(docs, 'tmdb', 999001, 'tv')).toBeUndefined();
    });

    it('maps a Fribb movie through the TMDB movie namespace', () => {
        expect(show(built(), 'tmdb', 999004, 'movie')).toMatchObject({ imdbId: 'tt0000005', type: 'MOVIE' });
    });
});

describe('parseExternalReadId', () => {
    it('parses the episode and root forms', () => {
        expect(service.parseExternalReadId('tmdb:1396:1:1')).toEqual({ provider: 'tmdb', externalId: 1396, season: 1, episode: 1 });
        expect(service.parseExternalReadId('tvdb:81189')).toEqual({ provider: 'tvdb', externalId: 81189, season: null, episode: null });
        expect(service.parseExternalReadId('tvdb:81189:0:3')).toEqual({ provider: 'tvdb', externalId: 81189, season: 0, episode: 3 });
    });

    it('rejects other namespaces and malformed forms', () => {
        expect(service.parseExternalReadId('mal:52991:1')).toBeNull();
        expect(service.parseExternalReadId('tt0903747:1:1')).toBeNull();
        expect(service.parseExternalReadId('tmdb:1396:1')).toBeNull();
        expect(service.parseExternalReadId('tmdb:abc:1:1')).toBeNull();
        expect(service.parseExternalReadId('tmdb:1396:1:0')).toBeNull();
    });
});

describe('resolveReadId', () => {
    const docs = () => service.buildEntries({ fribb: FRIBB, wikidata: WD });

    it('translates episode forms through the show entry, numbers kept', async () => {
        seedRepository(docs());
        await expect(service.resolveReadId('tmdb:1396:2:5')).resolves.toBe('tt0903747:2:5');
        await expect(service.resolveReadId('tvdb:81189:1:1')).resolves.toBe('tt0903747:1:1');
    });

    it('translates episode forms through a proven season entry', async () => {
        seedRepository(docs());
        await expect(service.resolveReadId('tmdb:95479:2:1')).resolves.toBe('tt12343534:2:1');
        await expect(service.resolveReadId('tvdb:366524:1:3')).resolves.toBe('tt12343534:1:3');
    });

    it('translates bare roots only when every entry agrees', async () => {
        seedRepository(docs());
        await expect(service.resolveReadId('tmdb:1396')).resolves.toBe('tt0903747');
        await expect(service.resolveReadId('tmdb:999004')).resolves.toBe('tt0000005');
        await expect(service.resolveReadId('tmdb:999102')).resolves.toBe('tmdb:999102');
    });

    it('passes unmapped and foreign IDs through unchanged', async () => {
        seedRepository(docs());
        await expect(service.resolveReadId('tmdb:424242:1:1')).resolves.toBe('tmdb:424242:1:1');
        await expect(service.resolveReadId('tt0903747:1:1')).resolves.toBe('tt0903747:1:1');
        await expect(service.resolveReadId('mal:52991:1')).resolves.toBe('mal:52991:1');
    });

    it('honors the kill switch', async () => {
        seedRepository(docs());
        process.env.EXTERNAL_ID_LOOKUP = 'off';
        await expect(service.resolveReadId('tmdb:1396:1:1')).resolves.toBe('tmdb:1396:1:1');
    });
});

describe('refresh', () => {
    it('fetches both sources, builds, and stores with counts', async () => {
        axios.get.mockImplementation(async (url, opts) => {
            if (url === service.FRIBB_URL) return { data: FRIBB };
            const q = (opts && opts.params && opts.params.query) || '';
            const prop = q.includes('P4983') ? '1396' : q.includes('P4947') ? '999101' : '81189';
            const imdb = q.includes('P4947') ? 'tt0000011' : 'tt0903747';
            return { data: { results: { bindings: [{ imdb: { value: imdb }, x: { value: prop } }] } } };
        });
        // MIN_ENTRIES floor is 5000; pad the Wikidata side with
        // generated rows so the fixture build clears it.
        const baseImpl = axios.get.getMockImplementation();
        axios.get.mockImplementation(async (url, opts) => {
            const res = await baseImpl(url, opts);
            if (url !== service.FRIBB_URL && res.data.results.bindings.length === 1 && (opts.params.query || '').includes('P4983')) {
                const bindings = [...res.data.results.bindings];
                for (let i = 0; i < 6000; i++) {
                    bindings.push({ imdb: { value: `tt${2000000 + i}` }, x: { value: String(500000 + i) } });
                }
                return { data: { results: { bindings } } };
            }
            return res;
        });
        const count = await service.refresh();
        expect(count).toBeGreaterThan(5000);
        expect(repository.replaceEntries).toHaveBeenCalledTimes(1);
        const [, , counts] = repository.replaceEntries.mock.calls[0];
        expect(counts.tmdbShows).toBeGreaterThan(0);
        // 1 from Wikidata (Breaking Bad) + 3 from the Fribb
        // fixture shows (Frieren, Jujutsu Kaisen, Attack on Titan).
        expect(counts.tvdbShows).toBe(4);
    });

    it('keeps the previous map when a source fails', async () => {
        axios.get.mockImplementation(async (url) => {
            if (url === service.FRIBB_URL) return { data: FRIBB };
            throw new Error('sparql down');
        });
        await expect(service.refresh()).rejects.toThrow('sparql down');
        expect(repository.replaceEntries).not.toHaveBeenCalled();
    });

    it('stores only mappings for shows we carry', async () => {
        axios.get.mockImplementation(async (url, opts) => {
            if (url === service.FRIBB_URL) return { data: FRIBB };
            const q = (opts && opts.params && opts.params.query) || '';
            if (q.includes('P4983')) {
                const bindings = [{ imdb: { value: 'tt0903747' }, x: { value: '1396' } }];
                for (let i = 0; i < 6000; i++) {
                    bindings.push({ imdb: { value: `tt${2000000 + i}` }, x: { value: String(500000 + i) } });
                }
                return { data: { results: { bindings } } };
            }
            if (q.includes('P4947')) {
                return { data: { results: { bindings: [{ imdb: { value: 'tt0000011' }, x: { value: '999101' } }] } } };
            }
            return { data: { results: { bindings: [{ imdb: { value: 'tt0903747' }, x: { value: '81189' } }] } } };
        });
        // Breaking Bad (tt0903747) and the movie are NOT carried:
        // their mappings must not be stored, while the Fribb shows
        // and the generated range are.
        repository.findOurShowIds.mockResolvedValue(new Set([
            'tt22248376', 'tt12343534', 'tt2560140',
            ...Array.from({ length: 6000 }, (_, i) => `tt${2000000 + i}`)
        ]));
        await service.refresh();
        const [storedDocs, , counts] = repository.replaceEntries.mock.calls[0];
        expect(storedDocs.some(d => d.imdbId === 'tt0903747')).toBe(false);
        expect(storedDocs.some(d => d.imdbId === 'tt0000011')).toBe(false);
        expect(counts.tvdbShows).toBe(3);
        expect(counts.ourShows).toBe(6003);
    });
});
