const { BaseRepository } = require('./base.repository');
const mongoService = require('../services/mongodb');

// External ID map: TMDB and TVDB IDs translated to IMDb IDs for
// the public read endpoints, built by
// src/services/external-id-map.js from two cross-reference
// sources (the community anime ID dataset and Wikidata). Two doc
// shapes share the collection:
//
//   season entry: { _id: '<provider>:<externalId>:s<providerSeason>',
//                   provider, externalId, kind: 'season',
//                   providerSeason, imdbId, imdbSeason, type: 'TV' }
//     One provider season of one show proven to be one IMDb
//     season of one IMDb show (anime dataset evidence, where the
//     provider season assignments were cross-checked).
//
//   show entry:   { _id: '<provider>:<externalId>:show:<mediaType>',
//                   provider, externalId, kind: 'show',
//                   mediaType: 'tv' | 'movie', imdbId,
//                   type: 'TV' | 'MOVIE' }
//     The provider show (or movie) as a whole is one IMDb show
//     (or movie); seasons and episodes addressed under it keep
//     their numbers, because both providers number a series'
//     official seasons the way the IMDb episode list does.
//
// A singleton meta doc ({ _id: 'meta', refreshedAt, counts })
// records the last build; it carries no provider field, so the
// finders below never match it. Entries whose evidence was
// ambiguous are absent by construction (the builder drops them),
// so a miss here means "unknown ID" and the read routes fall back
// to exactly what an unknown IMDb ID gets.
class ExternalIdMapRepository extends BaseRepository {
    constructor() {
        super('externalIdMap');
        this.indicesCreated = false;
    }

    async ensureInit() {
        await super.ensureInit();
        if (this.indicesCreated) return;
        try {
            await this.collection.createIndex({ provider: 1, externalId: 1, kind: 1 });
            await this.collection.createIndex({ provider: 1, externalId: 1, providerSeason: 1 });
            this.indicesCreated = true;
        } catch (e) {
            console.warn('[ExternalIdMapRepository] Index creation warning:', e.message);
        }
    }

    async findSeason(provider, externalId, providerSeason) {
        await this.ensureInit();
        return this.collection.findOne({ provider, externalId, kind: 'season', providerSeason });
    }

    async findShows(provider, externalId) {
        await this.ensureInit();
        return this.collection.find({ provider, externalId, kind: 'show' }).toArray();
    }

    async findSeasons(provider, externalId) {
        await this.ensureInit();
        return this.collection.find({ provider, externalId, kind: 'season' }).toArray();
    }

    async countEntries() {
        await this.ensureInit();
        return this.collection.countDocuments({ provider: { $exists: true } });
    }

    // The IMDb IDs of every show this service actually carries
    // (catalog docs plus the segment store's series IDs). The map
    // build intersects its cross-reference output with this set:
    // the public datasets name hundreds of thousands of shows we
    // have no segments for, and provider lookups for those answer
    // as unknown IDs either way, so baking them would only grow
    // the collection (and the database) for nothing.
    async findOurShowIds() {
        await this.ensureInit();
        const ids = new Set();
        const catalog = await mongoService.getCollection('catalog');
        if (catalog) {
            for (const id of await catalog.distinct('imdbId')) {
                if (typeof id === 'string' && /^tt\d+$/.test(id)) ids.add(id);
            }
        }
        const skips = await mongoService.getCollection('skips');
        if (skips) {
            for (const id of await skips.distinct('seriesId')) {
                if (typeof id === 'string' && /^tt\d+$/.test(id)) ids.add(id);
            }
        }
        return ids;
    }

    async getMeta() {
        await this.ensureInit();
        return this.collection.findOne({ _id: 'meta' });
    }

    // Replace the map contents with a freshly built entry set:
    // upsert every new doc, then drop docs the new set no longer
    // carries. Readers keep working against the previous docs
    // while the upserts land; a doc only disappears at the end,
    // when the new set is fully in.
    async replaceEntries(docs, refreshedAt, counts) {
        await this.ensureInit();
        if (docs.length > 0) {
            const ops = docs.map(d => ({
                replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true }
            }));
            // Bulk writes are chunked: a full build carries well
            // over one hundred thousand docs.
            for (let i = 0; i < ops.length; i += 1000) {
                await this.collection.bulkWrite(ops.slice(i, i + 1000), { ordered: false });
            }
        }
        const keep = new Set(docs.map(d => d._id));
        const existing = await this.collection.find(
            { provider: { $exists: true } }, { projection: { _id: 1 } }).toArray();
        const stale = existing.map(d => d._id).filter(id => !keep.has(id));
        for (let i = 0; i < stale.length; i += 1000) {
            await this.collection.deleteMany({ _id: { $in: stale.slice(i, i + 1000) } });
        }
        await this.collection.replaceOne(
            { _id: 'meta' },
            { _id: 'meta', refreshedAt, counts },
            { upsert: true }
        );
    }
}

module.exports = new ExternalIdMapRepository();
