const { BaseRepository, LRUCache } = require('./base.repository');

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
    // clear any previous expiry.
    async setCache(key, value, ttlMs) {
        await this.ensureInit();
        this.cache.delete(key);
        const set = { value, updatedAt: new Date().toISOString() };
        const update = { $set: set };
        if (ttlMs) {
            set.expiresAt = new Date(Date.now() + ttlMs).toISOString();
        } else {
            update.$unset = { expiresAt: '' };
        }
        return await this.updateOne(
            { key },
            update,
            { upsert: true }
        );
    }
}

module.exports = new CacheRepository();
