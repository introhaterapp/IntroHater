const catalogRepository = require('../../src/repositories/catalog.repository');

// The episodes route reads show metadata through
// findShowMetaByImdbId so a cold payload build never pays for
// the catalog doc's baked segments (the bulk of a large show's
// doc). These tests pin the contract: the strip happens
// server-side via $addFields (all other fields survive), and
// the result is cached apart from the full-doc cache so a
// stripped doc can never leak to a caller that needs the bake.
describe('catalog meta read (findShowMetaByImdbId)', () => {
    let aggregate;

    beforeEach(() => {
        catalogRepository.cache.clear();
        aggregate = jest.fn();
        catalogRepository.collection = { aggregate };
        catalogRepository.indicesCreated = true;
    });

    afterEach(() => {
        catalogRepository.collection = null;
        catalogRepository.indicesCreated = false;
        catalogRepository.cache.clear();
    });

    it('strips episode segments server-side via $addFields and returns the doc', async () => {
        const doc = { imdbId: 'tt0000001', title: 'Show', episodes: { '1:1': { season: 1, episode: 1, count: 1 } } };
        aggregate.mockReturnValue({ toArray: async () => [doc] });
        const out = await catalogRepository.findShowMetaByImdbId('tt0000001');
        expect(out).toBe(doc);
        const pipeline = aggregate.mock.calls[0][0];
        expect(pipeline[0]).toEqual({ $match: { imdbId: 'tt0000001' } });
        // $addFields, not $project: every other top-level field
        // (title, totalSegments, ...) survives the read.
        expect(pipeline[1].$addFields).toBeDefined();
        expect(pipeline[1].$project).toBeUndefined();
        const serialized = JSON.stringify(pipeline[1].$addFields);
        expect(serialized).toContain('$objectToArray');
        expect(serialized).toContain('$filter');
        expect(serialized).toContain('segments');
    });

    it('caches under a meta: key, separate from the full-doc cache', async () => {
        const doc = { imdbId: 'tt0000001', episodes: {} };
        aggregate.mockReturnValue({ toArray: async () => [doc] });
        await catalogRepository.findShowMetaByImdbId('tt0000001');
        const again = await catalogRepository.findShowMetaByImdbId('tt0000001');
        expect(again).toBe(doc);
        expect(aggregate).toHaveBeenCalledTimes(1);
        expect(catalogRepository.cache.has('meta:tt0000001')).toBe(true);
        expect(catalogRepository.cache.has('tt0000001')).toBe(false);
    });

    it('returns null when the show does not exist', async () => {
        aggregate.mockReturnValue({ toArray: async () => [] });
        await expect(catalogRepository.findShowMetaByImdbId('tt9999999')).resolves.toBeNull();
    });
});

// The season route reads the catalog through
// findShowSeasonByImdbId so a cold season read moves only that
// season's episode entries instead of the whole doc. These
// tests pin the contract: the cut happens server-side via a
// $filter on the episode keys' numeric season part (the same
// test the route applies in JS), all other fields survive, and
// the result is cached apart from the full-doc cache.
describe('catalog season slice read (findShowSeasonByImdbId)', () => {
    let aggregate;

    beforeEach(() => {
        catalogRepository.cache.clear();
        aggregate = jest.fn();
        catalogRepository.collection = { aggregate };
        catalogRepository.indicesCreated = true;
    });

    afterEach(() => {
        catalogRepository.collection = null;
        catalogRepository.indicesCreated = false;
        catalogRepository.cache.clear();
    });

    it('filters episode keys server-side to the requested season and returns the doc', async () => {
        const doc = { imdbId: 'tt0000001', title: 'Show', episodes: { '1:1': { season: 1, episode: 1, count: 1 } } };
        aggregate.mockReturnValue({ toArray: async () => [doc] });
        const out = await catalogRepository.findShowSeasonByImdbId('tt0000001', 1);
        expect(out).toBe(doc);
        const pipeline = aggregate.mock.calls[0][0];
        expect(pipeline[0]).toEqual({ $match: { imdbId: 'tt0000001' } });
        expect(pipeline[1].$addFields).toBeDefined();
        expect(pipeline[1].$project).toBeUndefined();
        const filter = pipeline[1].$addFields.episodes.$arrayToObject.$filter;
        expect(filter).toBeDefined();
        // The season test is the numeric season part of the key:
        // split on ':', convert to int (malformed parts fall to
        // -1 via onError), compare against the requested season.
        const cond = filter.cond.$eq;
        expect(cond[1]).toBe(1);
        const serialized = JSON.stringify(cond[0]);
        expect(serialized).toContain('$split');
        expect(serialized).toContain('$$ep.k');
        expect(serialized).toContain('$convert');
        expect(cond[0].$convert.onError).toBe(-1);
    });

    it('caches under a season: key, separate from the full-doc and meta caches', async () => {
        const doc = { imdbId: 'tt0000001', episodes: { '2:1': { season: 2, episode: 1, count: 1 } } };
        aggregate.mockReturnValue({ toArray: async () => [doc] });
        await catalogRepository.findShowSeasonByImdbId('tt0000001', 2);
        const again = await catalogRepository.findShowSeasonByImdbId('tt0000001', 2);
        expect(again).toBe(doc);
        expect(aggregate).toHaveBeenCalledTimes(1);
        expect(catalogRepository.cache.has('season:tt0000001:2')).toBe(true);
        expect(catalogRepository.cache.has('tt0000001')).toBe(false);
        expect(catalogRepository.cache.has('meta:tt0000001')).toBe(false);
    });

    it('keys the cache per season', async () => {
        aggregate.mockReturnValue({ toArray: async () => [{ imdbId: 'tt0000001', episodes: {} }] });
        await catalogRepository.findShowSeasonByImdbId('tt0000001', 1);
        await catalogRepository.findShowSeasonByImdbId('tt0000001', 2);
        expect(aggregate).toHaveBeenCalledTimes(2);
    });

    it('returns null when the show does not exist', async () => {
        aggregate.mockReturnValue({ toArray: async () => [] });
        await expect(catalogRepository.findShowSeasonByImdbId('tt9999999', 1)).resolves.toBeNull();
    });
});

// The prewarm supplement signal: catalog shows ranked by
// tracked episode count, ids and counts only.
describe('catalog largest shows (getLargestShows)', () => {
    let aggregate;

    beforeEach(() => {
        catalogRepository.cache.clear();
        aggregate = jest.fn();
        catalogRepository.collection = { aggregate };
        catalogRepository.indicesCreated = true;
    });

    afterEach(() => {
        catalogRepository.collection = null;
        catalogRepository.indicesCreated = false;
        catalogRepository.cache.clear();
    });

    it('ranks by episode count descending and caps the result', async () => {
        const rows = [{ imdbId: 'tt0000002', episodeCount: 100 }, { imdbId: 'tt0000001', episodeCount: 50 }];
        aggregate.mockReturnValue({ toArray: async () => rows });
        const out = await catalogRepository.getLargestShows(30);
        expect(out).toBe(rows);
        const pipeline = aggregate.mock.calls[0][0];
        expect(JSON.stringify(pipeline[0])).toContain('$objectToArray');
        expect(pipeline[1]).toEqual({ $sort: { episodeCount: -1 } });
        expect(pipeline[2]).toEqual({ $limit: 30 });
    });
});
