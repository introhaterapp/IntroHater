// The show episodes route used to read a show's segment docs
// twice per request (once for statuses, once for timings) with
// an anchored regex the planner could not bound, which made
// long shows take ten-plus seconds to open. These tests pin the
// replacement reads: one combined pass on a tight fullId range
// for the whole show, and a season-prefix range for the season
// route's store enumeration.

const mockCollection = {
    createIndex: jest.fn(async () => 'ok'),
    aggregate: jest.fn(),
};

jest.mock('../../src/services/mongodb', () => ({
    getCollection: jest.fn(async () => mockCollection),
}));

const skipRepository = require('../../src/repositories/skip.repository');

describe('skip repository show reads', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        skipRepository.collection = null;
        skipRepository.indicesCreated = false;
        mockCollection.aggregate.mockImplementation(() => ({ toArray: async () => [] }));
    });

    it('getShowSegmentRows matches the bare id plus the episode range, never a regex', async () => {
        await skipRepository.getShowSegmentRows('tt0434665');
        expect(mockCollection.aggregate).toHaveBeenCalledTimes(1);
        const [pipeline, options] = mockCollection.aggregate.mock.calls[0];
        expect(JSON.stringify(pipeline)).not.toContain('$regex');
        expect(pipeline[0].$match.$or).toEqual([
            { fullId: 'tt0434665' },
            { fullId: { $gte: 'tt0434665:', $lt: 'tt0434665;' } }
        ]);
        expect(options).toEqual({ batchSize: 10000 });
        const project = pipeline[pipeline.length - 1].$project;
        // The union of the two old projections: status fields and
        // timings in a single row shape.
        for (const field of ['videoId', 'label', 'verified', 'source', 'start', 'end', 'votes']) {
            expect(project).toHaveProperty(field);
        }
    });

    it('getSeasonStoreEpisodes bounds the range to exactly one season and parses episode numbers', async () => {
        mockCollection.aggregate.mockImplementation(() => ({
            toArray: async () => [
                { fullId: 'tt0434665:1:2' },
                { fullId: 'tt0434665:1:10' },
                { fullId: 'tt0434665:1:2' },
                { fullId: 'tt0434665:1' },
                { fullId: 'junk' }
            ]
        }));
        const episodes = await skipRepository.getSeasonStoreEpisodes('tt0434665', 1);
        const [pipeline] = mockCollection.aggregate.mock.calls[0];
        // '2' < ':' keeps season 12 below the lower bound; the
        // upper bound sits just past every episode suffix.
        expect(pipeline[0].$match.fullId).toEqual({ $gte: 'tt0434665:1:', $lt: 'tt0434665:1:~' });
        expect(episodes).toEqual([2, 10]);
    });
});
