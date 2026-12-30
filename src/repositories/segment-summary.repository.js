const { BaseRepository, LRUCache } = require('./base.repository');

// Per-show segment summaries (the episodes route's read model).
// One doc per show holding, for every episode, the per-label
// status/serving fold the episodes and season routes used to
// compute by aggregating the whole skips collection on a cold
// cache (6+ seconds on this database for a long series, ~29s for
// the longest). The fold is baked ahead of time by skip-service
// (buildShowSegmentSummary) and kept fresh per episode on every
// segment write, the same maintenance pattern as the catalog
// bake. Only docs marked complete were built from a full pass;
// partial docs are never served.
class SegmentSummaryRepository extends BaseRepository {
    constructor() {
        super('segmentSummaries');
        // Shorter TTL than the shared default: summaries change on
        // every segment write, and the episodes route's own SWR
        // cache already tolerates staleness of this order.
        this.cache = new LRUCache({ max: 500, ttl: 1000 * 60 });
        this.indicesCreated = false;
    }

    async ensureInit() {
        if (this.indicesCreated) return;
        await super.ensureInit();
        try {
            await this.collection.createIndex({ imdbId: 1 }, { unique: true });
            this.indicesCreated = true;
        } catch (e) {
            console.warn("[SegmentSummaryRepository] Index creation warning:", e.message);
        }
    }

    async findByImdbId(imdbId) {
        await this.ensureInit();
        const cached = this.cache.get(imdbId);
        if (cached) return cached;
        const result = await this.collection.findOne({ imdbId });
        if (result) this.cache.set(imdbId, result);
        return result;
    }

    // Completed summaries ranked by episode count, largest
    // first. The boot-time prewarm's primary signal: the shows
    // whose episodes fold is most expensive are the ones whose
    // summaries hold the most episodes. Only the id and the
    // count cross the wire.
    async getLargestSummaries(limit) {
        await this.ensureInit();
        return await this.aggregate([
            { $match: { complete: true } },
            {
                $project: {
                    imdbId: 1,
                    episodeCount: { $size: { $objectToArray: { $ifNull: ['$episodes', {}] } } }
                }
            },
            { $sort: { episodeCount: -1 } },
            { $limit: limit }
        ]);
    }

    // Full build: replace the whole summary doc.
    async upsertSummary(imdbId, summary) {
        await this.ensureInit();
        this.cache.delete(imdbId);
        return await this.replaceOne({ imdbId }, { imdbId, ...summary }, { upsert: true });
    }

    // Per-episode refresh after a segment write. Deliberately NOT
    // an upsert: a summary only becomes servable when a full build
    // marks it complete, so a lone episode update on a show that
    // was never built must not create a partial doc the routes
    // would trust. No match is a silent no-op.
    async setEpisode(imdbId, epKey, entry) {
        await this.ensureInit();
        this.cache.delete(imdbId);
        return await this.updateOne(
            { imdbId },
            { $set: { [`episodes.${epKey}`]: entry, updatedAt: new Date().toISOString() } }
        );
    }

    // Remove one episode entry (arm116): the per-episode refresh
    // uses it when a write lands on an implausible episode key,
    // so a key the gate rejects is evicted from the baked
    // summary instead of being refreshed into it. Same no-upsert
    // discipline as setEpisode.
    async unsetEpisode(imdbId, epKey) {
        await this.ensureInit();
        this.cache.delete(imdbId);
        return await this.updateOne(
            { imdbId },
            { $unset: { [`episodes.${epKey}`]: '' }, $set: { updatedAt: new Date().toISOString() } }
        );
    }

    async setSeriesSkip(imdbId, hasSeriesSkip) {
        await this.ensureInit();
        this.cache.delete(imdbId);
        return await this.updateOne(
            { imdbId },
            { $set: { hasSeriesSkip: !!hasSeriesSkip, updatedAt: new Date().toISOString() } }
        );
    }
}

module.exports = new SegmentSummaryRepository();
