const { BaseRepository, LRUCache } = require('./base.repository');
const { parseFullId } = require('../utils/validate');

// Contributor identities that are data sources or plumbing, not
// accounts: bulk importers and the labels the write paths stamp
// for unattributed submissions. Excluded from the public
// contributor board (arm108).
const NON_ACCOUNT_CONTRIBUTORS = [
    'skipdb', 'publicmetadb', 'theintrodb', 'introdb', 'aniskip',
    'auto-import', 'chapter-bot', 'user', 'community', 'importer',
    'fallback', 'device', 'anonymous', 'system', 'GLOBAL_STATS'
];

class SkipRepository extends BaseRepository {
    constructor() {
        super('skips');
        this.cache = new LRUCache({ max: 500, ttl: 1000 * 60 * 5 }); 
        this.indicesCreated = false;
    }

    async ensureInit() {
        if (this.indicesCreated) return;
        await super.ensureInit();
        try {
            await this.collection.createIndex({ fullId: 1 }, { unique: true });
            await this.collection.createIndex({ seriesId: 1 });
            this.indicesCreated = true;
        } catch (e) {
            console.warn("[SkipRepository] Index creation warning:", e.message);
        }
    }

    async findByFullId(fullId) {
        const cached = this.cache.get(`full:${fullId}`);
        if (cached) return cached;

        const result = await this.findOne({ fullId });
        if (result) this.cache.set(`full:${fullId}`, result);
        return result;
    }

    async findByFullIdRegex(pattern, options = 'i') {
        
        return await this.find({ fullId: { $regex: pattern, $options: options } });
    }

    async findBySeriesId(seriesId) {
        const cached = this.cache.get(`series:${seriesId}`);
        if (cached) return cached;

        const result = await this.find({ seriesId }, {
            projection: { segments: 1, fullId: 1 },
            batchSize: 1000
        });

        if (result && result.length > 0) {
            this.cache.set(`series:${seriesId}`, result);
        }
        return result;
    }

    async addSegment(fullId, segment, seriesId = null) {
        await this.ensureInit();

        
        this.cache.delete(`full:${fullId}`);
        const actualSeriesId = seriesId || parseFullId(fullId).seriesId || null;
        if (actualSeriesId) {
            this.cache.delete(`series:${actualSeriesId}`);
        }

        const update = {
            $push: { segments: segment }
        };

        if (actualSeriesId) {
            update.$set = { seriesId: actualSeriesId };
        }

        const result = await this.updateOne(
            { fullId },
            update,
            { upsert: true }
        );
        this.notifySegmentsWritten(fullId);
        return result;
    }

    // Segment-write notification. skip-service registers a
    // callback here (the repository cannot require the service
    // without a cycle) to keep the per-show segment summary fresh
    // on every write, the same moments the catalog bake is
    // refreshed. Fire-and-forget by contract: a failing callback
    // must never fail or slow the write itself.
    notifySegmentsWritten(fullId) {
        if (typeof this.onSegmentsWritten !== 'function') return;
        try {
            this.onSegmentsWritten(fullId);
        } catch { /* the summary self-heals on the next read or rebuild */ }
    }

    async getContributorBreakdown(userId) {
        // Phase 0 WS2: with SOFT_DELETE_V2 on, soft-deleted segments no
        // longer count toward contributor stats. The post-$unwind match
        // is the precise per-segment filter.
        const postUnwindMatch = { 'segments.contributors': userId };
        if (process.env.SOFT_DELETE_V2 === 'true') {
            postUnwindMatch['segments.deletedAt'] = { $exists: false };
        }
        return await this.aggregate([
            { $match: { 'segments.contributors': userId } },
            { $unwind: '$segments' },
            { $match: postUnwindMatch },
            {
                $group: {
                    _id: '$segments.label',
                    count: { $sum: 1 },
                    verified: { $sum: { $cond: [{ $eq: ['$segments.verified', true] }, 1, 0] } },
                    fullIds: { $addToSet: '$fullId' }
                }
            }
        ]);
    }

    async getGlobalStats() {
        return await this.aggregate([
            { $project: { numSegments: { $size: { $ifNull: ["$segments", []] } } } },
            { $group: { _id: null, total: { $sum: "$numSegments" } } }
        ]);
    }

    async getPendingModeration() {
        return await this.find({
            $or: [
                { "segments.verified": { $ne: true } },
                { "segments.reportCount": { $gt: 0 } }
            ]
        });
    }

    async updateSegments(fullId, segments) {
        this.cache.delete(`full:${fullId}`);
        const seriesId = parseFullId(fullId).seriesId;
        if (seriesId) {
            this.cache.delete(`series:${seriesId}`);
        }
        const result = await this.updateOne({ fullId }, { $set: { segments } });
        this.notifySegmentsWritten(fullId);
        return result;
    }

    
    async getRecentSegments(limit = 20) {
        return await this.aggregate([
            { $unwind: "$segments" },
            { $match: { "segments.createdAt": { $exists: true } } },
            { $sort: { "segments.createdAt": -1 } },
            { $limit: limit },
            {
                $project: {
                    _id: 0,
                    videoId: "$fullId",
                    label: { $ifNull: ["$segments.label", "Intro"] },
                    createdAt: "$segments.createdAt",
                    source: { $ifNull: ["$segments.source", "community"] }
                }
            }
        ]);
    }

    // Public review queue (Loop 12 F05): newest community segments that
    // are not verified yet and not hidden by any moderation state.
    // Imported/mirrored rows are excluded: the queue is for community
    // submissions awaiting community confirmation.
    async getReviewQueue(limit = 50) {        return await this.aggregate([
            { $unwind: "$segments" },
            {
                $match: {
                    "segments.verified": { $ne: true },
                    "segments.deletedAt": { $exists: false },
                    "segments.held": { $ne: true },
                    "segments.heldSeries": { $ne: true },
                    "segments.quarantined": { $ne: true },
                    $or: [
                        { "segments.source": { $in: ["user", "device", "community"] } },
                        { "segments.source": { $exists: false } },
                        { "segments.source": null }
                    ]
                }
            },
            { $sort: { "segments.createdAt": -1 } },
            { $limit: limit },
            {
                $project: {
                    _id: 0,
                    videoId: "$fullId",
                    label: { $ifNull: ["$segments.label", "Intro"] },
                    start: "$segments.start",
                    end: "$segments.end",
                    votes: { $ifNull: ["$segments.votes", 0] },
                    reportCount: { $ifNull: ["$segments.reportCount", 0] },
                    createdAt: "$segments.createdAt"
                }
            }
        ]);
    }

    // All visible segments for one show (every episode doc), flattened.
    // Used by the contribute worklist to mark each label Live / In review.
    async getSegmentsForShow(imdbId, { coverageOnly = false } = {}) {
        // Search needs only the distinct ids surviving the same
        // visibility gate. Keep the legacy projection for other callers.
        const match = coverageOnly && /^tt\d+$/.test(imdbId)
            ? { $or: [{ fullId: imdbId }, { fullId: { $gte: imdbId + ':', $lt: imdbId + ';' } }] }
            : { fullId: { $regex: `^${imdbId}(:|$)` } };
        const docs = await this.aggregate([
            { $match: match },
            { $unwind: "$segments" },
            {
                $match: {
                    "segments.deletedAt": { $exists: false },
                    "segments.held": { $ne: true },
                    "segments.heldSeries": { $ne: true },
                    "segments.quarantined": { $ne: true }
                }
            },
            ...(coverageOnly ? [
                { $group: { _id: "$fullId" } },
                { $project: { _id: 0, videoId: "$_id" } }
            ] : [{
                $project: {
                    _id: 0,
                    videoId: "$fullId",
                    label: { $ifNull: ["$segments.label", "Intro"] },
                    verified: { $ifNull: ["$segments.verified", false] },
                    source: { $ifNull: ["$segments.source", null] }
                }
            }])
        ], coverageOnly ? { batchSize: 10000 } : {});
        return docs;
    }

    // Same visible set as getSegmentsForShow, with the timings the
    // player v2 skipTimes summary needs (the worklist projection above
    // predates it and stays untouched). Verified flag and votes ride
    // along so the caller can pick the serving segment per label with
    // the same rule getCurrentSegment uses (verified, most votes).
    async getSegmentsForShowWithTimes(imdbId) {
        const docs = await this.aggregate([
            { $match: { fullId: { $regex: `^${imdbId}(:|$)` } } },
            { $unwind: "$segments" },
            {
                $match: {
                    "segments.deletedAt": { $exists: false },
                    "segments.held": { $ne: true },
                    "segments.heldSeries": { $ne: true },
                    "segments.quarantined": { $ne: true }
                }
            },
            {
                $project: {
                    _id: 0,
                    videoId: "$fullId",
                    label: { $ifNull: ["$segments.label", "Intro"] },
                    start: "$segments.start",
                    end: "$segments.end",
                    votes: { $ifNull: ["$segments.votes", 0] },
                    verified: { $ifNull: ["$segments.verified", false] },
                    source: { $ifNull: ["$segments.source", null] }
                }
            }
        ]);
        return docs;
    }


    // One pass over a show's episode docs carrying every field the
    // read routes need (status flags plus timings and votes). This
    // replaces the pair of full reads the episodes route used to
    // run back to back (getSegmentsForShow for statuses, then
    // getSegmentsForShowWithTimes for timings): the two returned
    // the same visible set, and on this database the document
    // fetch is the expensive part, so reading it twice doubled
    // the route's latency for nothing. The match is a range on
    // the fullId index (plus the bare show id) instead of the
    // anchored regex, whose (:|$) alternation made the planner
    // scan every key in the index. batchSize keeps the cursor
    // from dribbling the rows back in small batches.
    async getShowSegmentRows(imdbId) {
        const docs = await this.aggregate([
            {
                $match: {
                    $or: [
                        { fullId: imdbId },
                        { fullId: { $gte: `${imdbId}:`, $lt: `${imdbId};` } }
                    ]
                }
            },
            { $unwind: "$segments" },
            {
                $match: {
                    "segments.deletedAt": { $exists: false },
                    "segments.held": { $ne: true },
                    "segments.heldSeries": { $ne: true },
                    "segments.quarantined": { $ne: true }
                }
            },
            {
                $project: {
                    _id: 0,
                    videoId: "$fullId",
                    label: { $ifNull: ["$segments.label", "Intro"] },
                    start: "$segments.start",
                    end: "$segments.end",
                    votes: { $ifNull: ["$segments.votes", 0] },
                    verified: { $ifNull: ["$segments.verified", false] },
                    source: { $ifNull: ["$segments.source", null] },
                    seriesSkip: { $ifNull: ["$segments.seriesSkip", false] }
                }
            }
        ], { batchSize: 10000 });
        return docs;
    }

    // Episode numbers the segment store holds for one season of
    // one show. The season route used to enumerate these by
    // reading every segment doc of the whole show; the prefix
    // range touches only this season's docs. The range bounds
    // are exact: "tt1:1:" to "tt1:1:~" contains season 1's
    // episode ids and no other season's (season 12 sorts below
    // the lower bound, because '2' < ':').
    async getSeasonStoreEpisodes(imdbId, season) {
        const prefix = `${imdbId}:${season}:`;
        const docs = await this.aggregate([
            { $match: { fullId: { $gte: prefix, $lt: `${prefix}~` } } },
            { $project: { _id: 0, fullId: 1 } }
        ], { batchSize: 1000 });
        const episodes = new Set();
        for (const d of docs) {
            const parts = String((d && d.fullId) || '').split(':');
            if (parts.length < 3) continue;
            const e = parseInt(parts[2], 10);
            if (Number.isInteger(e)) episodes.add(e);
        }
        return [...episodes].sort((a, b) => a - b);
    }
    // Whole stored docs for an explicit list of fullIds, in
    // chunked $in reads. The batched season read asks for
    // exactly the episodes the per-episode fan-out would have
    // read one by one (the ones the catalog bake does not
    // cover): fetching a whole season's docs unconditionally
    // moved megabytes the fan-out never touches on shows whose
    // bake covers most episodes (measured on the largest
    // season: 1,136 docs / 2.3 MB in the store, 736 of them
    // bake-covered). Docs come back whole: the caller runs
    // their segments through the same serve/merge pipeline
    // the per-episode read uses, and the field-dropping
    // projection getShowSegmentRows applies for the summary
    // fold would change what that pipeline can serve here.
    // Each doc also lands in the findByFullId cache under its
    // own key, the same entries (same whole-doc shape) the
    // fan-out would have populated.
    async getEpisodeDocs(fullIds) {
        const wanted = [...new Set((fullIds || []).filter(Boolean))];
        const docs = [];
        for (let i = 0; i < wanted.length; i += 500) {
            const chunk = wanted.slice(i, i + 500);
            const found = await this.find(
                { fullId: { $in: chunk } },
                { batchSize: 1000 }
            );
            docs.push(...(found || []));
        }
        for (const doc of docs) {
            if (doc && doc.fullId) this.cache.set(`full:${doc.fullId}`, doc);
        }
        return docs;
    }

    // Review queue grouped by episode + label, candidates side by side
    // (the side-by-side review: compare timings on one timeline, pick
    // the right one). Only community submissions are reviewable here.
    async getReviewGroups(limit = 30) {
        return await this.aggregate([
            { $unwind: "$segments" },
            {
                $match: {
                    "segments.verified": { $ne: true },
                    "segments.deletedAt": { $exists: false },
                    "segments.held": { $ne: true },
                    "segments.heldSeries": { $ne: true },
                    "segments.quarantined": { $ne: true },
                    $or: [
                        { "segments.source": { $in: ["user", "device", "community"] } },
                        { "segments.source": { $exists: false } },
                        { "segments.source": null }
                    ]
                }
            },
            {
                $group: {
                    _id: {
                        videoId: "$fullId",
                        label: { $ifNull: ["$segments.label", "Intro"] }
                    },
                    candidates: {
                        $push: {
                            start: "$segments.start",
                            end: "$segments.end",
                            votes: { $ifNull: ["$segments.votes", 0] },
                            reportCount: { $ifNull: ["$segments.reportCount", 0] },
                            createdAt: "$segments.createdAt"
                        }
                    },
                    latestAt: { $max: "$segments.createdAt" }
                }
            },
            { $sort: { latestAt: -1 } },
            { $limit: limit },
            {
                $project: {
                    _id: 0,
                    videoId: "$_id.videoId",
                    label: "$_id.label",
                    candidates: 1,
                    latestAt: 1
                }
            }
        ]);
    }
    // Per-account segment counts from the segment store itself
    // (arm108): every stored segment names the accounts that
    // contributed it in segments.contributors, across every submit
    // door (web session, device header, API key). Soft-deleted
    // segments do not count.
    async aggregateContributorCounts() {
        await this.ensureInit();
        if (!this.collection) return [];
        const rows = await this.collection.aggregate([
            { $unwind: '$segments' },
            { $match: { 'segments.deletedAt': { $exists: false } } },
            { $unwind: '$segments.contributors' },
            { $match: { 'segments.contributors': { $type: 'string', $ne: '', $nin: NON_ACCOUNT_CONTRIBUTORS } } },
            { $group: { _id: '$segments.contributors', segments: { $sum: 1 } } },
            { $sort: { segments: -1 } }
        ]).toArray();
        return rows.map(r => ({ userId: r._id, segments: r.segments }));
    }
}

module.exports = new SkipRepository();
