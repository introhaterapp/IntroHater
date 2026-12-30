// Anime ID map: the strict dataset build rules, the read-ID
// grammar, and IMDb translation for the public read endpoints.
//
// The contract under test (see src/services/anime-id-map.js):
// an anime ID translates only when the mapping evidence proves
// the IMDb show AND the season; everything else resolves to the
// ID unchanged, which is exactly the unknown-ID behavior the
// read routes have always had.

jest.mock('axios');
jest.mock('../../src/repositories/anime-id-map.repository', () => ({
    findByMalId: jest.fn(),
    findByAnilistId: jest.fn(),
    findByImdbId: jest.fn(),
    getMeta: jest.fn(),
    countEntries: jest.fn(),
    replaceEntries: jest.fn()
}));

let axios;

// Dataset rows modeled on the real cross-reference dataset.
const FRIEREN = { type: 'TV', mal_id: 52991, anilist_id: 154587, imdb_id: ['tt22248376'], kitsu_id: 46474, season: { tvdb: 1, tmdb: 1 } };
const JJK_S1 = { type: 'TV', mal_id: 40748, anilist_id: 113415, imdb_id: ['tt12343534'], season: { tvdb: 1, tmdb: 1 } };
const JJK_S2 = { type: 'TV', mal_id: 51009, anilist_id: 145064, imdb_id: ['tt12343534'], season: { tvdb: 2, tmdb: 2 } };
const AOT_S1 = { type: 'TV', mal_id: 16498, anilist_id: 16498, imdb_id: ['tt2560140'], season: { tvdb: 1, tmdb: 1 } };
const AOT_S3_PART1 = { type: 'TV', mal_id: 35760, anilist_id: 99147, imdb_id: ['tt2560140'], season: { tvdb: 3, tmdb: 3 } };
const AOT_S3_PART2 = { type: 'TV', mal_id: 38524, anilist_id: 104578, imdb_id: ['tt2560140'], season: { tvdb: 3, tmdb: 3 } };
const NO_SEASON = { type: 'TV', mal_id: 21, anilist_id: 21, imdb_id: ['tt0388629'] };
const MULTI_IMDB = { type: 'TV', mal_id: 999001, anilist_id: 999001, imdb_id: ['tt0000001', 'tt0000002'], season: { tvdb: 1, tmdb: 1 } };
const SEASON_DISAGREE = { type: 'TV', mal_id: 999002, anilist_id: 999002, imdb_id: ['tt0000003'], season: { tvdb: 1, tmdb: 2 } };
const OVA_ENTRY = { type: 'OVA', mal_id: 999003, anilist_id: 999003, imdb_id: ['tt0000004'], season: { tvdb: 1, tmdb: 1 } };
const MOVIE_ENTRY = { type: 'MOVIE', mal_id: 999004, anilist_id: 999004, imdb_id: ['tt0000005'] };

const FIXTURE = [FRIEREN, JJK_S1, JJK_S2, AOT_S1, AOT_S3_PART1, AOT_S3_PART2, NO_SEASON, MULTI_IMDB, SEASON_DISAGREE, OVA_ENTRY, MOVIE_ENTRY];

let service;
let repository;

beforeEach(() => {
    jest.resetModules();
    axios = require('axios');
    repository = require('../../src/repositories/anime-id-map.repository');
    repository.findByMalId.mockResolvedValue(null);
    repository.findByAnilistId.mockResolvedValue(null);
    repository.findByImdbId.mockResolvedValue([]);
    repository.getMeta.mockResolvedValue({ refreshedAt: new Date() });
    repository.countEntries.mockResolvedValue(5848);
    repository.replaceEntries.mockResolvedValue();
    service = require('../../src/services/anime-id-map');
    delete process.env.ANIME_ID_LOOKUP;
});

function seedRepository(entries) {
    const byMal = new Map(entries.map(e => [e.malId, e]));
    const byAnilist = new Map(entries.filter(e => e.anilistId != null).map(e => [e.anilistId, e]));
    repository.findByMalId.mockImplementation(async (id) => byMal.get(id) || null);
    repository.findByAnilistId.mockImplementation(async (id) => byAnilist.get(id) || null);
}

describe('buildEntries (strict mapping rules)', () => {
    const built = () => service.buildEntries(FIXTURE);
    const byMal = (entries, malId) => entries.find(e => e.malId === malId);

    it('maps a single-season show with its season', () => {
        expect(byMal(built(), 52991)).toEqual({
            malId: 52991, anilistId: 154587, imdbId: 'tt22248376', season: 1, type: 'TV'
        });
    });

    it('keeps per-season entries of one show apart (JJK S1 vs S2)', () => {
        const entries = built();
        expect(byMal(entries, 40748)).toMatchObject({ imdbId: 'tt12343534', season: 1 });
        expect(byMal(entries, 51009)).toMatchObject({ imdbId: 'tt12343534', season: 2 });
    });

    it('drops both entries when two entries claim the same show season (split parts)', () => {
        const entries = built();
        expect(byMal(entries, 35760)).toBeUndefined();
        expect(byMal(entries, 38524)).toBeUndefined();
        // The unambiguous seasons of the same show still map.
        expect(byMal(entries, 16498)).toMatchObject({ imdbId: 'tt2560140', season: 1 });
    });

    it('drops entries with no season assignment', () => {
        expect(byMal(built(), 21)).toBeUndefined();
    });

    it('drops entries with more than one distinct IMDb ID', () => {
        expect(byMal(built(), 999001)).toBeUndefined();
    });

    it('drops entries whose TVDB and TMDB seasons disagree', () => {
        expect(byMal(built(), 999002)).toBeUndefined();
    });

    it('drops non-TV, non-MOVIE types', () => {
        expect(byMal(built(), 999003)).toBeUndefined();
    });

    it('keeps movies with a null season', () => {
        expect(byMal(built(), 999004)).toEqual({
            malId: 999004, anilistId: 999004, imdbId: 'tt0000005', season: null, type: 'MOVIE'
        });
    });

    it('returns an empty list for a non-array dataset', () => {
        expect(service.buildEntries(null)).toEqual([]);
        expect(service.buildEntries({})).toEqual([]);
    });
});

describe('parseAnimeReadId', () => {
    it('parses the episode and bare forms of both namespaces', () => {
        expect(service.parseAnimeReadId('mal:52991:5')).toEqual({ namespace: 'mal', externalId: 52991, episode: 5 });
        expect(service.parseAnimeReadId('mal:52991')).toEqual({ namespace: 'mal', externalId: 52991, episode: null });
        expect(service.parseAnimeReadId('anilist:154587:12')).toEqual({ namespace: 'anilist', externalId: 154587, episode: 12 });
        expect(service.parseAnimeReadId('anilist:154587')).toEqual({ namespace: 'anilist', externalId: 154587, episode: null });
    });

    it('rejects malformed and foreign IDs', () => {
        for (const bad of ['mal:abc:1', 'mal:52991:0', 'mal:52991:10000', 'mal::1', 'mal:', 'anilist:-5:1',
            'tt0903747:1:1', 'kitsu:12345:7', 'mal:52991:1:5', 'anidb:123:1', '', null, undefined, 42]) {
            expect(service.parseAnimeReadId(bad)).toBeNull();
        }
    });
});

describe('resolveReadId', () => {
    beforeEach(() => {
        seedRepository(service.buildEntries(FIXTURE));
    });

    it('translates a mapped MAL episode ID to the aligned IMDb episode', async () => {
        await expect(service.resolveReadId('mal:52991:1')).resolves.toBe('tt22248376:1:1');
        await expect(service.resolveReadId('mal:51009:1')).resolves.toBe('tt12343534:2:1');
        await expect(service.resolveReadId('mal:40748:24')).resolves.toBe('tt12343534:1:24');
    });

    it('translates AniList IDs through the same entries', async () => {
        await expect(service.resolveReadId('anilist:154587:2')).resolves.toBe('tt22248376:1:2');
        await expect(service.resolveReadId('anilist:145064:1')).resolves.toBe('tt12343534:2:1');
    });

    it('translates a bare entry ID to the bare IMDb ID', async () => {
        await expect(service.resolveReadId('mal:52991')).resolves.toBe('tt22248376');
        await expect(service.resolveReadId('anilist:113415')).resolves.toBe('tt12343534');
    });

    it('translates movies to the bare IMDb ID, for no episode or episode 1 only', async () => {
        await expect(service.resolveReadId('mal:999004')).resolves.toBe('tt0000005');
        await expect(service.resolveReadId('mal:999004:1')).resolves.toBe('tt0000005');
        await expect(service.resolveReadId('mal:999004:2')).resolves.toBe('mal:999004:2');
    });

    it('passes unmapped and ambiguous IDs through unchanged', async () => {
        await expect(service.resolveReadId('mal:424242:1')).resolves.toBe('mal:424242:1');
        // AoT season 3 entries are excluded by the ambiguity rule,
        // so they behave as unknown IDs.
        await expect(service.resolveReadId('mal:35760:1')).resolves.toBe('mal:35760:1');
        await expect(service.resolveReadId('mal:21:5')).resolves.toBe('mal:21:5');
    });

    it('passes non-anime IDs through unchanged without touching the map', async () => {
        await expect(service.resolveReadId('tt0903747:1:1')).resolves.toBe('tt0903747:1:1');
        await expect(service.resolveReadId('kitsu:12345:7')).resolves.toBe('kitsu:12345:7');
        // The legacy four-part prefixed form is not this feature's.
        await expect(service.resolveReadId('mal:52991:1:5')).resolves.toBe('mal:52991:1:5');
        expect(repository.findByMalId).not.toHaveBeenCalled();
        expect(repository.findByAnilistId).not.toHaveBeenCalled();
    });

    it('passes everything through when the kill switch is off', async () => {
        process.env.ANIME_ID_LOOKUP = 'off';
        await expect(service.resolveReadId('mal:52991:1')).resolves.toBe('mal:52991:1');
        expect(repository.findByMalId).not.toHaveBeenCalled();
    });

    it('passes the ID through when the map read fails', async () => {
        repository.findByMalId.mockRejectedValue(new Error('db down'));
        await expect(service.resolveReadId('mal:52991:1')).resolves.toBe('mal:52991:1');
    });
});

describe('refresh', () => {
    it('writes the built entries for a healthy dataset', async () => {
        const generated = [];
        for (let i = 0; i < 1500; i++) {
            generated.push({
                type: 'TV', mal_id: 100000 + i, anilist_id: 200000 + i,
                imdb_id: [`tt${3000000 + i}`], season: { tvdb: 1, tmdb: 1 }
            });
        }
        axios.get.mockResolvedValue({ data: [...generated, FRIEREN] });
        const count = await service.refresh();
        expect(count).toBe(1501);
        expect(repository.replaceEntries).toHaveBeenCalledTimes(1);
        const written = repository.replaceEntries.mock.calls[0][0];
        expect(written).toHaveLength(1501);
        expect(written.find(e => e.malId === 52991)).toMatchObject({ imdbId: 'tt22248376', season: 1 });
    });

    it('refuses to overwrite the map with a suspiciously small build', async () => {
        axios.get.mockResolvedValue({ data: FIXTURE });
        await expect(service.refresh()).rejects.toThrow(/below the 1000 floor/);
        expect(repository.replaceEntries).not.toHaveBeenCalled();
    });
});

describe('getEntriesForImdbId (catalog reverse lookup)', () => {
    const FRIEREN_DOC = { malId: 52991, anilistId: 154587, imdbId: 'tt22248376', season: 1, type: 'TV' };
    const JJK_S1_DOC = { malId: 40748, anilistId: 113415, imdbId: 'tt12343534', season: 1, type: 'TV' };
    const JJK_S2_DOC = { malId: 51009, anilistId: 145064, imdbId: 'tt12343534', season: 2, type: 'TV' };

    it('returns the mapped entries for a show, without the imdbId field', async () => {
        repository.findByImdbId.mockResolvedValue([FRIEREN_DOC]);
        await expect(service.getEntriesForImdbId('tt22248376')).resolves.toEqual([
            { malId: 52991, anilistId: 154587, season: 1, type: 'TV' }
        ]);
        expect(repository.findByImdbId).toHaveBeenCalledWith('tt22248376');
    });

    it('sorts a multi-entry show by season (JJK S1 before S2)', async () => {
        repository.findByImdbId.mockResolvedValue([JJK_S2_DOC, JJK_S1_DOC]);
        const entries = await service.getEntriesForImdbId('tt12343534');
        expect(entries.map(e => e.malId)).toEqual([40748, 51009]);
        expect(entries.map(e => e.season)).toEqual([1, 2]);
    });

    it('returns an empty list for an unmapped show', async () => {
        repository.findByImdbId.mockResolvedValue([]);
        await expect(service.getEntriesForImdbId('tt0903747')).resolves.toEqual([]);
    });

    it('returns an empty list when the kill switch is off, without a lookup', async () => {
        process.env.ANIME_ID_LOOKUP = 'off';
        repository.findByImdbId.mockResolvedValue([FRIEREN_DOC]);
        await expect(service.getEntriesForImdbId('tt22248376')).resolves.toEqual([]);
        expect(repository.findByImdbId).not.toHaveBeenCalled();
        delete process.env.ANIME_ID_LOOKUP;
    });

    it('returns an empty list for malformed IMDb IDs, without a lookup', async () => {
        for (const bad of ['not-an-id', 'tt123', 'tt22248376:1:1', '', null, undefined, 42]) {
            await expect(service.getEntriesForImdbId(bad)).resolves.toEqual([]);
        }
        expect(repository.findByImdbId).not.toHaveBeenCalled();
    });

    it('returns an empty list when the repository read fails', async () => {
        repository.findByImdbId.mockRejectedValue(new Error('db down'));
        await expect(service.getEntriesForImdbId('tt22248376')).resolves.toEqual([]);
    });
});
