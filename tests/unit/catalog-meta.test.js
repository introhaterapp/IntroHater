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
