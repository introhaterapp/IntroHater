// Duration median read path (player v2, SPEC section 6 addition 4):
// the weighted median over observation buckets and the stored-median
// reader. Phase 0 wrote the buckets; v2 is the first reader, and the
// write path is untouched by this suite.

jest.mock('../../src/services/mongodb', () => ({
    getCollection: jest.fn(),
    connect: jest.fn(),
    close: jest.fn()
}));

const mongo = require('../../src/services/mongodb');
const obs = require('../../src/services/duration-observations');

describe('duration-observations: medianFromBuckets', () => {
    test('null for missing, empty, or count-less buckets', () => {
        expect(obs.medianFromBuckets(null)).toBeNull();
        expect(obs.medianFromBuckets(undefined)).toBeNull();
        expect(obs.medianFromBuckets([])).toBeNull();
        expect(obs.medianFromBuckets([{ duration: 1800, count: 0 }])).toBeNull();
        expect(obs.medianFromBuckets([{ duration: 'abc', count: 3 }])).toBeNull();
        expect(obs.medianFromBuckets([null, { count: 2 }])).toBeNull();
    });

    test('single bucket is its own median', () => {
        expect(obs.medianFromBuckets([{ duration: 2543.5, count: 7 }])).toBe(2543.5);
    });

    test('odd total picks the middle observation', () => {
        // expanded: 1000, 2000, 2000, 2000, 3000 -> median 2000
        const buckets = [
            { duration: 1000, count: 1 },
            { duration: 2000, count: 3 },
            { duration: 3000, count: 1 }
        ];
        expect(obs.medianFromBuckets(buckets)).toBe(2000);
    });

    test('even total averages the two middle observations', () => {
        // expanded: 1000, 2000, 3000, 4000 -> median (2000+3000)/2
        const buckets = [
            { duration: 1000, count: 1 },
            { duration: 2000, count: 1 },
            { duration: 3000, count: 1 },
            { duration: 4000, count: 1 }
        ];
        expect(obs.medianFromBuckets(buckets)).toBe(2500);
    });

    test('weighted buckets: the heavy bucket owns the middle', () => {
        // expanded: 1000 x1, 2543 x9, 3600 x1 -> median 2543 despite outliers
        const buckets = [
            { duration: 3600, count: 1 },
            { duration: 1000, count: 1 },
            { duration: 2543, count: 9 }
        ];
        expect(obs.medianFromBuckets(buckets)).toBe(2543);
    });

    test('unsorted input is fine and the input is not mutated', () => {
        const buckets = [
            { duration: 3000, count: 1 },
            { duration: 1000, count: 1 }
        ];
        expect(obs.medianFromBuckets(buckets)).toBe(2000);
        expect(buckets[0].duration).toBe(3000);
    });
});

describe('duration-observations: getMedianDuration', () => {
    let col;
    beforeEach(() => {
        jest.clearAllMocks();
        col = { findOne: jest.fn() };
        mongo.getCollection.mockResolvedValue(col);
    });

    test('returns the median of the stored buckets for the episode', async () => {
        col.findOne.mockResolvedValue({
            fullId: 'tt0903747:1:1',
            buckets: [
                { duration: 2540, count: 2 },
                { duration: 2543.5, count: 3 },
                { duration: 3600, count: 1 }
            ]
        });
        await expect(obs.getMedianDuration('tt0903747:1:1')).resolves.toBe(2543.5);
        expect(mongo.getCollection).toHaveBeenCalledWith('durationObservations');
        expect(col.findOne).toHaveBeenCalledWith(
            { fullId: 'tt0903747:1:1' },
            { projection: { buckets: 1 } }
        );
    });

    test('null when the episode has no observation doc', async () => {
        col.findOne.mockResolvedValue(null);
        await expect(obs.getMedianDuration('tt0903747:1:1')).resolves.toBeNull();
    });

    test('null when the doc has no usable buckets', async () => {
        col.findOne.mockResolvedValue({ fullId: 'tt0903747:1:1', buckets: [] });
        await expect(obs.getMedianDuration('tt0903747:1:1')).resolves.toBeNull();
    });

    test('null when storage is unavailable, and never throws', async () => {
        mongo.getCollection.mockResolvedValue(null);
        await expect(obs.getMedianDuration('tt0903747:1:1')).resolves.toBeNull();
        mongo.getCollection.mockRejectedValue(new Error('mongo down'));
        await expect(obs.getMedianDuration('tt0903747:1:1')).resolves.toBeNull();
        col.findOne.mockRejectedValue(new Error('read failed'));
        mongo.getCollection.mockResolvedValue(col);
        await expect(obs.getMedianDuration('tt0903747:1:1')).resolves.toBeNull();
    });

    test('null for a malformed fullId without touching storage', async () => {
        await expect(obs.getMedianDuration('')).resolves.toBeNull();
        await expect(obs.getMedianDuration(null)).resolves.toBeNull();
        await expect(obs.getMedianDuration(42)).resolves.toBeNull();
        expect(mongo.getCollection).not.toHaveBeenCalled();
    });
});
