const { BaseRepository } = require('./base.repository');

// Anime ID map: one doc per anime entry that can be resolved to an
// IMDb show or movie with a provable season alignment, built from
// the community anime ID cross-reference dataset by
// src/services/anime-id-map.js. Docs look like:
//   { malId, anilistId, imdbId, season, type }
// where season is the IMDb season the entry's episodes belong to
// (null for movies) and type is 'TV' or 'MOVIE'. A singleton meta
// doc ({ _id: 'meta', refreshedAt }) records the last build; it has
// no malId field, so the entry finders below never match it.
//
// The map is what lets the public read endpoints answer MAL and
// AniList IDs: an entry here is the only evidence accepted for
// translating an anime ID into an IMDb ID. Entries whose season
// alignment could not be proven are absent by construction (the
// builder drops them), so a miss here means "unknown ID" and the
// read routes fall back to exactly what an unknown IMDb ID gets.
class AnimeIdMapRepository extends BaseRepository {
    constructor() {
        super('animeIdMap');
        this.indicesCreated = false;
    }

    async ensureInit() {
        await super.ensureInit();
        if (this.indicesCreated) return;
        try {
            await this.collection.createIndex({ malId: 1 }, { unique: true });
            await this.collection.createIndex({ anilistId: 1 });
            await this.collection.createIndex({ imdbId: 1 });
            this.indicesCreated = true;
        } catch (e) {
            console.warn('[AnimeIdMapRepository] Index creation warning:', e.message);
        }
    }

    async findByMalId(malId) {
        await this.ensureInit();
        return this.collection.findOne({ malId });
    }

    async findByAnilistId(anilistId) {
        await this.ensureInit();
        return this.collection.findOne({ anilistId });
    }

    // Reverse lookup for the catalog pages: every entry that maps
    // to one IMDb show or movie. A show normally has one entry per
    // mapped season (Jujutsu Kaisen has two), a movie has one.
    async findByImdbId(imdbId) {
        await this.ensureInit();
        return this.collection.find({ imdbId }).toArray();
    }

    async countEntries() {
        await this.ensureInit();
        return this.collection.countDocuments({ malId: { $exists: true } });
    }

    async getMeta() {
        await this.ensureInit();
        return this.collection.findOne({ _id: 'meta' });
    }

    // Replace the map contents with a freshly built entry set:
    // upsert every new doc, then drop docs the new set no longer
    // carries. Readers keep working against the previous docs while
    // the upserts land; a doc only disappears at the end, when the
    // new set is fully in.
    async replaceEntries(docs, refreshedAt) {
        await this.ensureInit();
        if (docs.length > 0) {
            const ops = docs.map(d => ({
                replaceOne: { filter: { malId: d.malId }, replacement: d, upsert: true }
            }));
            await this.collection.bulkWrite(ops, { ordered: false });
        }
        const keep = docs.map(d => d.malId);
        await this.collection.deleteMany({ malId: { $exists: true, $nin: keep } });
        await this.collection.replaceOne(
            { _id: 'meta' },
            { _id: 'meta', refreshedAt },
            { upsert: true }
        );
    }
}

module.exports = new AnimeIdMapRepository();
