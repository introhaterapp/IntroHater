const { BaseRepository, LRUCache } = require('./base.repository');

// Lookup results stored through this repository are re-fetchable from
// upstream and, when they yield segments, get baked into the skips and
// catalog stores. They are stamped with an `expireAt` BSON Date and a
// TTL index physically deletes them after LOOKUP_TTL_MS, so the caches
// collection stays bounded. (The older `expiresAt` ISO-string field is
// only a logical read expiry; those documents were never deleted,
// which is how the collection once grew past a million documents.)
const LOOKUP_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// Durable state and config live in the same collection and must NEVER
// expire: indexer progress (`indexer:*`) and service config
// (`system:*`, e.g. automod and moderation settings). Writes under
// these prefixes actively clear `expireAt`, and the TTL index below
// only applies to documents that carry the field at all, so the TTL
// monitor can never select a state or config document.
const NON_EXPIRING_KEY = /^(indexer|system):/;

class CacheRepository extends BaseRepository {
    constructor() {
        super('caches');
        this.cache = new LRUCache({ max: 1000, ttl: 1000 * 60 * 10 });
        this.indicesCreated = false;
    }

    async ensureInit() {
        if (this.indicesCreated) return;
        await super.ensureInit();
        try {
            await this.collection.createIndex({ key: 1 }, { unique: true });
            await this.collection.createIndex(
                { expireAt: 1 },
                {
                    name: 'expireAt_ttl',
                    expireAfterSeconds: 0,
                    partialFilterExpression: { expireAt: { $exists: true } }
                }
            );
            // Backfill: stamp lookup documents written before the TTL
            // existed. State/config keys are excluded by the same
            // prefix rule setCache applies, so they never receive an
            // expireAt here either. Idempotent: once stamped, documents
            // no longer match the filter.
            await this.collection.updateMany(
                { key: { $not: NON_EXPIRING_KEY }, expireAt: { $exists: false } },
                { $set: { expireAt: new Date(Date.now() + LOOKUP_TTL_MS) } }
            );
            this.indicesCreated = true;
        } catch {  }
    }

    _isExpired(doc) {
        return !!(doc && doc.expiresAt && new Date(doc.expiresAt).getTime() <= Date.now());
    }

    async getCache(key) {
        const cached = this.cache.get(key);
        if (cached) return this._isExpired(cached) ? null : cached.value;

        const doc = await this.findOne({ key });
        if (doc) {
            if (this._isExpired(doc)) return null;
            this.cache.set(key, doc);
            return doc.value;
        }
        return null;
    }

    // Like getCache, but returns the stored document itself (or null
    // when nothing is stored). Callers that cache negative results
    // (value: null) need this to tell a cached miss apart from no
    // entry at all — getCache returns null for both. An entry past its
    // expiresAt reads as no entry, so a TTL'd negative result gets
    // re-checked upstream once it lapses.
    async getCacheEntry(key) {
        const cached = this.cache.get(key);
        if (cached) return this._isExpired(cached) ? null : cached;

        const doc = await this.findOne({ key });
        if (doc) {
            if (this._isExpired(doc)) return null;
            this.cache.set(key, doc);
            return doc;
        }
        return null;
    }

    // ttlMs is optional: when given, the entry expires that many ms
    // from now (used for negative results, so an upstream that later
    // gains the data is eventually re-checked). Writes without a TTL
    // clear any previous expiry. Independently of ttlMs, lookup keys
    // are stamped with `expireAt` so the TTL index physically deletes
    // them after LOOKUP_TTL_MS; state/config keys (see NON_EXPIRING_KEY)
    // have any expireAt cleared instead.
    async setCache(key, value, ttlMs) {
        await this.ensureInit();
        this.cache.delete(key);
        const set = { value, updatedAt: new Date().toISOString() };
        const unset = {};
        if (ttlMs) {
            set.expiresAt = new Date(Date.now() + ttlMs).toISOString();
        } else {
            unset.expiresAt = '';
        }
        if (NON_EXPIRING_KEY.test(key)) {
            unset.expireAt = '';
        } else {
            set.expireAt = new Date(Date.now() + LOOKUP_TTL_MS);
        }
        const update = { $set: set };
        if (Object.keys(unset).length) update.$unset = unset;
        return await this.updateOne(
            { key },
            update,
            { upsert: true }
        );
    }
}

module.exports = new CacheRepository();
