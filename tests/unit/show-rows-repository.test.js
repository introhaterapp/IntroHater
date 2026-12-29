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
    find: jest.fn(),
    findOne: jest.fn(),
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

    it('getSeasonEpisodeDocs reads one season of whole docs in a single range find', async () => {
        const docs = [
            { fullId: 'tt0434665:1:2', segments: [{ start: 1, end: 90 }] },
            { fullId: 'tt0434665:1:10', segments: [] }
        ];
        const cursor = {
            project: jest.fn().mockReturnThis(),
            batchSize: jest.fn().mockReturnThis(),
            sort: jest.fn().mockReturnThis(),
            skip: jest.fn().mockReturnThis(),
            limit: jest.fn().mockReturnThis(),
            toArray: async () => docs
        };
        mockCollection.find.mockReturnValue(cursor);
        const out = await skipRepository.getSeasonEpisodeDocs('tt0434665', 1);
        expect(mockCollection.find).toHaveBeenCalledTimes(1);
        const [query] = mockCollection.find.mock.calls[0];
        // Same bounds as the enumeration range: exactly this
        // season's docs, no regex.
        expect(query).toEqual({ fullId: { $gte: 'tt0434665:1:', $lt: 'tt0434665:1:~' } });
        expect(JSON.stringify(query)).not.toContain('$regex');
        // No projection: the served payload needs the whole
        // stored segment, and the cache entries below must be
        // the whole-doc shape findByFullId would have stored.
        expect(cursor.project).not.toHaveBeenCalled();
        expect(cursor.batchSize).toHaveBeenCalledWith(1000);
        expect(out).toEqual(docs);
    });

    it('getSeasonEpisodeDocs fills the findByFullId cache the fan-out would have filled', async () => {
        const doc = { fullId: 'tt0434665:1:2', segments: [{ start: 1, end: 90 }] };
        const cursor = {
            batchSize: jest.fn().mockReturnThis(),
            toArray: async () => [doc]
        };
        mockCollection.find.mockReturnValue(cursor);
        await skipRepository.getSeasonEpisodeDocs('tt0434665', 1);
        const hit = await skipRepository.findByFullId('tt0434665:1:2');
        expect(hit).toEqual(doc);
        expect(mockCollection.findOne).not.toHaveBeenCalled();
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
