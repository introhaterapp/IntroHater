const { BaseRepository } = require('./base.repository');

// Episode absence assertions (arm109): a contributor's claim that
// one episode has no segment of one label ("this episode has no
// intro"), stored in the episodeAbsences collection. One doc per
// assertion:
//
//   { fullId, label, status, submittedBy, source, createdAt,
//     moderatedAt, moderatedBy, supersededAt, supersededBy }
//
// status walks the moderation lifecycle: 'pending' on submission,
// 'approved' or 'rejected' when a moderator resolves it in the
// admin queue, and 'superseded' when a verified segment for the
// same episode and label makes the claim moot. Only 'approved'
// assertions are ever served, and only while no verified segment
// of that label exists for the episode (the service re-checks at
// read time). Assertions never create segments and never live in
// the skips collection.
class AbsenceRepository extends BaseRepository {
    constructor() {
        super('episodeAbsences');
        this.indicesCreated = false;
    }

    async ensureInit() {
        await super.ensureInit();
        if (this.indicesCreated) return;
        try {
            await this.collection.createIndex({ fullId: 1, label: 1, status: 1 });
            await this.collection.createIndex({ status: 1, createdAt: 1 });
            this.indicesCreated = true;
        } catch (e) {
            console.warn('[AbsenceRepository] Index creation warning:', e.message);
        }
    }

    async insert(doc) {
        await this.ensureInit();
        const result = await this.collection.insertOne(doc);
        return { ...doc, _id: result.insertedId };
    }

    async findById(id) {
        await this.ensureInit();
        const { ObjectId } = require('mongodb');
        let oid;
        try { oid = new ObjectId(id); } catch { return null; }
        return this.collection.findOne({ _id: oid });
    }

    // The live assertion for one episode + label, if any: a
    // pending or approved one blocks a duplicate submission.
    async findActive(fullId, label) {
        await this.ensureInit();
        return this.collection.findOne({ fullId, label, status: { $in: ['pending', 'approved'] } });
    }

    async findPending() {
        await this.ensureInit();
        return this.collection.find({ status: 'pending' }).sort({ createdAt: 1 }).toArray();
    }

    async findApproved(fullId) {
        await this.ensureInit();
        return this.collection.find({ fullId, status: 'approved' }).toArray();
    }

    // Approved assertions for every episode of one show (the
    // per-episode payload surface). fullIds are IMDb episode IDs,
    // so the show's episodes share the '<imdbId>:' prefix.
    async findApprovedForShow(imdbId) {
        await this.ensureInit();
        const prefix = `${imdbId}:`;
        return this.collection.find({
            status: 'approved',
            fullId: { $regex: `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` }
        }).toArray();
    }

    // Resolved assertions (everything a moderator or a verified
    // segment has decided): the nightly reputation evidence.
    async findResolved() {
        await this.ensureInit();
        return this.collection.find({ status: { $in: ['approved', 'rejected', 'superseded'] } }).toArray();
    }

    async updateStatus(id, patch) {
        await this.ensureInit();
        const { ObjectId } = require('mongodb');
        let oid;
        try { oid = new ObjectId(id); } catch { return null; }
        const result = await this.collection.findOneAndUpdate(
            { _id: oid },
            { $set: patch },
            { returnDocument: 'after' }
        );
        return result && result.value !== undefined ? result.value : result;
    }

    // Mark every live assertion for one episode + label
    // superseded (a verified segment now exists for it).
    async supersede(fullId, label, by) {
        await this.ensureInit();
        const result = await this.collection.updateMany(
            { fullId, label, status: { $in: ['pending', 'approved'] } },
            { $set: { status: 'superseded', supersededAt: new Date(), supersededBy: by || 'segment-approved' } }
        );
        return result.modifiedCount || 0;
    }

    // Same, for every episode of a series (a verified series-wide
    // segment supersedes the label across the show).
    async supersedeSeries(seriesId, label, by) {
        await this.ensureInit();
        const prefix = `${seriesId}:`;
        const result = await this.collection.updateMany(
            {
                label,
                status: { $in: ['pending', 'approved'] },
                fullId: { $regex: `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` }
            },
            { $set: { status: 'superseded', supersededAt: new Date(), supersededBy: by || 'series-segment-approved' } }
        );
        return result.modifiedCount || 0;
    }
}

module.exports = new AbsenceRepository();
