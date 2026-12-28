// The caches collection once grew past a million documents because
// lookup entries were never physically deleted (the old `expiresAt`
// field is only a logical read expiry). These tests pin the fix:
// lookup keys get an `expireAt` BSON Date covered by a partial TTL
// index, while durable state/config keys (indexer:*, system:*) can
// never carry the field, so the TTL monitor can never delete them.

const mockCollection = {
    createIndex: jest.fn(async () => 'ok'),
    updateMany: jest.fn(async () => ({ modifiedCount: 0 })),
    updateOne: jest.fn(async () => ({ upsertedCount: 1 })),
    findOne: jest.fn(async () => null),
};

jest.mock('../../src/services/mongodb', () => ({
    getCollection: jest.fn(async () => mockCollection),
}));

const cacheRepository = require('../../src/repositories/cache.repository');

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

describe('cache repository TTL', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        cacheRepository.indicesCreated = false;
        cacheRepository.collection = null;
        cacheRepository.cache.clear();
    });

    it('creates a partial TTL index on expireAt', async () => {
        await cacheRepository.ensureInit();
        const ttlCall = mockCollection.createIndex.mock.calls.find(
            ([fields]) => fields && fields.expireAt === 1
        );
        expect(ttlCall).toBeDefined();
        const options = ttlCall[1];
        expect(options.expireAfterSeconds).toBe(0);
        expect(options.partialFilterExpression).toEqual({ expireAt: { $exists: true } });
    });

    it('backfill stamps only non-state keys that lack expireAt', async () => {
        await cacheRepository.ensureInit();
        expect(mockCollection.updateMany).toHaveBeenCalledTimes(1);
        const [filter, update] = mockCollection.updateMany.mock.calls[0];
        expect(filter.expireAt).toEqual({ $exists: false });
        // The filter must exclude indexer:/system: keys; a stamped
        // state doc would become deletable by the TTL index.
        const notRegex = filter.key.$not;
        expect(notRegex.test('indexer:state')).toBe(true);
        expect(notRegex.test('indexer:introdb_state')).toBe(true);
        expect(notRegex.test('system:automod')).toBe(true);
        expect(notRegex.test('intro-lookup:tt123:1:1')).toBe(false);
        expect(update.$set.expireAt).toBeInstanceOf(Date);
    });

    it('stamps lookup writes with an expireAt Date about 7 days out', async () => {
        const before = Date.now();
        await cacheRepository.setCache('intro-lookup:tt123:1:1', [{ start: 1 }]);
        const [, update] = mockCollection.updateOne.mock.calls[0];
        expect(update.$set.expireAt).toBeInstanceOf(Date);
        const delta = update.$set.expireAt.getTime() - before;
        expect(delta).toBeGreaterThan(SEVEN_DAYS_MS - 5000);
        expect(delta).toBeLessThan(SEVEN_DAYS_MS + 60000);
    });

    it('keeps the negative-result expiresAt behaviour and still stamps expireAt', async () => {
        await cacheRepository.setCache('mal:tt123', null, 60 * 1000);
        const [, update] = mockCollection.updateOne.mock.calls[0];
        expect(update.$set.expiresAt).toBeDefined();
        expect(update.$set.expireAt).toBeInstanceOf(Date);
    });

    it.each(['indexer:state', 'indexer:introdb_state', 'indexer:theintrodb_state', 'indexer:skipdb_state', 'system:automod', 'system:moderation-nightly'])(
        'never stamps expireAt on durable key %s',
        async (key) => {
            await cacheRepository.setCache(key, { some: 'state' });
            const [, update] = mockCollection.updateOne.mock.calls[0];
            expect(update.$set.expireAt).toBeUndefined();
            expect(update.$unset.expireAt).toBe('');
        }
    );
});
