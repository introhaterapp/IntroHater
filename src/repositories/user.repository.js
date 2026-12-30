const { BaseRepository } = require('./base.repository');

class UserRepository extends BaseRepository {
    constructor() {
        super('users');
        this.tokensCollection = null;
    }

    async ensureInit() {
        await super.ensureInit();
        if (this.collection && !this.tokensCollection) {
            try {
                const mongoService = require('../services/mongodb');
                this.tokensCollection = await mongoService.getCollection('tokens');
                await this.collection.createIndex({ userId: 1 }, { unique: true });
                await this.collection.createIndex({ votes: -1, segments: -1 });
                if (this.tokensCollection) {
                    await this.tokensCollection.createIndex({ userId: 1 });
                }
            } catch {  }
        }
    }

    async findByUserId(userId) {
        return await this.findOne({ userId });
    }

    async getLeaderboard(limit, sortBy = 'votes') {
        await this.ensureInit();
        if (this.collection) {
            // The board's tabs re-sort the same payload client-side,
            // so the fetch itself must rank by the requested metric:
            // ranking by votes first and re-sorting the top 100 made
            // the "Most Segments" board a ranking of voters, not of
            // segment contributors.
            const field = sortBy === 'segments' ? 'segments' : sortBy === 'saved' ? 'savedTime' : 'votes';
            const sort = { [field]: -1, votes: -1, segments: -1 };
            return await this.collection.find()
                .sort(sort)
                .limit(limit)
                .toArray();
        }
        return [];
    }

    async getStatsAggregation() {
        return await this.aggregate([
            { $group: { _id: null, totalVotes: { $sum: "$votes" } } }
        ]);
    }

    async findGlobalStats() {
        return await this.findOne({ userId: "GLOBAL_STATS" });
    }

    async incrementGlobalSavedTime(duration) {
        return await this.updateOne(
            { userId: "GLOBAL_STATS" },
            { $inc: { totalSavedTime: duration } },
            { upsert: true }
        );
    }

    async findByUserIds(userIds) {
        await this.ensureInit();
        if (!this.collection || !userIds || userIds.length === 0) return [];
        return await this.collection.find({ userId: { $in: userIds } }).toArray();
    }

    async findTokenByUserId(userId) {
        await this.ensureInit();
        if (this.tokensCollection) {
            return await this.tokensCollection.findOne({ userId });
        }
        return null;
    }

    async upsertToken(userId, entry) {
        await this.ensureInit();
        if (this.tokensCollection) {
            return await this.tokensCollection.updateOne({ userId }, { $set: entry }, { upsert: true });
        }
    }

    async findOneToken(userId) {
        await this.ensureInit();
        if (this.tokensCollection) {
            return await this.tokensCollection.findOne({ userId });
        }
        return null;
    }
}

module.exports = new UserRepository();
