const { BaseRepository } = require('./base.repository');

class CatalogRepository extends BaseRepository {
    constructor() {
        super('catalog');
        this.indicesCreated = false;
    }

    async ensureInit() {
        if (this.indicesCreated) return;
        await super.ensureInit();
        try {
            await this.collection.createIndex({ imdbId: 1 }, { unique: true });
            this.indicesCreated = true;
        } catch (e) {
            console.warn("[CatalogRepository] Index creation warning:", e.message);
        }
    }

    async getCatalogData(query, skip, limit, search = '', sort = { title: 1 }) {
        await this.ensureInit();
        let finalQuery = { ...query };
        if (search) {
            finalQuery.$or = [
                { title: { $regex: search, $options: 'i' } },
                { imdbId: { $regex: search, $options: 'i' } }
            ];
        }

        const total = await this.collection.countDocuments(query);
        const filteredTotal = search ? await this.collection.countDocuments(finalQuery) : total;



        const items = await this.collection.find(finalQuery, {
            projection: { episodes: 0 }
        })
            .sort(sort)
            .skip(skip)
            .limit(limit)
            .toArray();

        return { items, total, filteredTotal };
    }

    async getCatalogStats(query) {
        await this.ensureInit();
        const showCount = await this.collection.countDocuments(query);
        const result = await this.collection.aggregate([
            { $match: query },
            {
                $project: {
                    numEpisodes: {
                        $size: {
                            $objectToArray: { $ifNull: ["$episodes", {}] }
                        }
                    }
                }
            },
            { $group: { _id: null, total: { $sum: "$numEpisodes" } } }
        ]).toArray();
        const episodeCount = result[0]?.total || 0;
        return { showCount, episodeCount };
    }

    async findByImdbId(imdbId, projection = null) {
        await this.ensureInit();
        if (!projection && this.cache.has(imdbId)) {
            return this.cache.get(imdbId);
        }

        const result = await this.collection.findOne({ imdbId }, { projection });
        if (result && !projection) {
            this.cache.set(imdbId, result);
        }
        return result;
    }

    // The show doc with every episode's baked segments stripped
    // server-side. The episodes route needs episode metadata plus
    // segment statuses (which come from the segment summary), not
    // the bake itself; for a long-running show the bake is most of
    // the doc's bytes, and reads on this Atlas tier cost seconds
    // per hundred KB, so the full doc made that route's cold build
    // cost more than the aggregation the summary replaced. The
    // strip filters the segments key out of each episode object
    // rather than picking fields, so every other episode and
    // top-level field survives untouched. Cached under its own
    // key: a stripped doc must never reach a caller that needs
    // the bake.
    async findShowMetaByImdbId(imdbId) {
        await this.ensureInit();
        const cacheKey = `meta:${imdbId}`;
        if (this.cache.has(cacheKey)) {
            return this.cache.get(cacheKey);
        }
        const docs = await this.collection.aggregate([
            { $match: { imdbId } },
            {
                $addFields: {
                    episodes: {
                        $arrayToObject: {
                            $map: {
                                input: { $objectToArray: { $ifNull: ['$episodes', {}] } },
                                as: 'ep',
                                in: {
                                    k: '$$ep.k',
                                    v: {
                                        $arrayToObject: {
                                            $filter: {
                                                input: { $objectToArray: '$$ep.v' },
                                                as: 'f',
                                                cond: { $ne: ['$$f.k', 'segments'] }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        ]).toArray();
        const result = docs[0] || null;
        if (result) {
            this.cache.set(cacheKey, result);
        }
        return result;
    }

    // The show doc with the episodes map cut down server-side to
    // one season. The season route enumerates its candidate
    // episodes from the catalog's keys for the requested season
    // only; reading the full doc to do that moved every season's
    // bake across the wire (867 KB for the largest show, ~10 s on
    // this Atlas tier) to use a few dozen keys. The filter keeps
    // an episode entry when the numeric season part of its key
    // equals the requested season, which is exactly the test the
    // route applies in JS (Number(parts[0]) === season): $convert
    // with onError reproduces Number() semantics for zero-padded
    // or malformed parts (they convert or fall to -1, which no
    // valid season equals), and the route still re-checks every
    // returned key itself, so the slice can only ever change how
    // many bytes move, never what the route serves. $addFields,
    // not $project, so every other field survives untouched.
    // Cached under its own key, like the meta read: a sliced doc
    // must never reach a caller that needs the full episodes map.
    async findShowSeasonByImdbId(imdbId, season) {
        await this.ensureInit();
        const cacheKey = `season:${imdbId}:${season}`;
        if (this.cache.has(cacheKey)) {
            return this.cache.get(cacheKey);
        }
        const docs = await this.collection.aggregate([
            { $match: { imdbId } },
            {
                $addFields: {
                    episodes: {
                        $arrayToObject: {
                            $filter: {
                                input: { $objectToArray: { $ifNull: ['$episodes', {}] } },
                                as: 'ep',
                                cond: {
                                    $eq: [
                                        {
                                            $convert: {
                                                input: { $arrayElemAt: [{ $split: ['$$ep.k', ':'] }, 0] },
                                                to: 'int',
                                                onError: -1,
                                                onNull: -1
                                            }
                                        },
                                        season
                                    ]
                                }
                            }
                        }
                    }
                }
            }
        ]).toArray();
        const result = docs[0] || null;
        if (result) {
            this.cache.set(cacheKey, result);
        }
        return result;
    }

    // Shows ranked by tracked episode count, largest first. The
    // boot-time prewarm's supplement signal: the catalog's own
    // size ranking for shows the segment summaries do not cover
    // yet. Only the id and the count cross the wire.
    async getLargestShows(limit) {
        await this.ensureInit();
        return await this.aggregate([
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

    async findByTitle(title) {
        await this.ensureInit();
        const normalizedTitle = title.toLowerCase().replace(/[^a-z0-9]/g, '');

        // Escape user input before using it as a regex — an unescaped
        // query like "[" is an invalid regex and errored the search.
        const escapedTitle = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const results = await this.collection.find({
            title: { $regex: escapedTitle, $options: 'i' }
        }).limit(10).toArray();

        if (results.length === 0) return null;

        const exactMatch = results.find(r =>
            r.title.toLowerCase().replace(/[^a-z0-9]/g, '') === normalizedTitle
        );

        return exactMatch || results[0];
    }

    // Title substring search over the catalog (player v2 search).
    // Returns full docs (episodes included: callers compute coverage
    // from them), title-sorted, capped. The query is escaped before it
    // becomes a regex, same as findByTitle.
    async searchTitles(query, limit = 100) {
        await this.ensureInit();
        const escaped = String(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return await this.collection.find({
            title: { $regex: escaped, $options: 'i' }
        }).sort({ title: 1 }).limit(limit).toArray();
    }

    // The fuzzy fallback's candidate pool (arm136): every
    // catalog title with its IMDb ID, projected down to the two
    // fields the scoring needs. The service caches the list; a
    // typo search is the only caller, and it only runs when the
    // exact search found nothing.
    async listTitleIndex() {
        await this.ensureInit();
        return await this.collection.find(
            { title: { $nin: [null, 'null', 'undefined', 'Unknown Title', ''] } },
            { projection: { imdbId: 1, title: 1 } }
        ).toArray();
    }

    async upsertCatalogEntry(imdbId, entry) {
        this.cache.delete(imdbId);
        return await this.replaceOne({ imdbId }, { imdbId, ...entry }, { upsert: true });
    }

    // Every catalog IMDb ID, sorted. The sitemap's carried-show
    // set (arm110): one /show/<id> URL per catalog show.
    async listAllImdbIds() {
        await this.ensureInit();
        const ids = await this.collection.distinct('imdbId');
        return ids
            .filter(id => typeof id === 'string' && /^tt\d+$/.test(id))
            .sort();
    }
}

module.exports = new CatalogRepository();
