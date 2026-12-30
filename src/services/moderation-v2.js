// Moderation V2 — database-facing services (SPEC:
// ~/workspace/introhater-moderation/SPEC.md). The decision rules live
// in ./consensus (pure); this module wires them to MongoDB:
//
//   * getSourceReputation — cached read of the nightly job's
//     per-source agreement rates, consulted at intake.
//   * getExceptions / resolveConflict — the owner's exceptions queue:
//     held segments (live from the skips collection) plus conflicts
//     (stored by the backfill / nightly job in moderationExceptions).
//   * runNightly — behavior demotions (report-only for the first
//     runs), source reputation, and conflict resurfacing.
//
// All state changes are soft (held flags, status fields), never hard
// deletes, consistent with the Phase 0 moderation flow. Every nightly
// action is written to moderationAudit with actor
// 'moderation-nightly' so it stays visible next to automod's entries.

const log = require('../utils/logger').child({ component: '[ModerationV2]' });
const skipRepository = require('../repositories/skip.repository');
const absenceRepository = require('../repositories/absence.repository');
const cacheRepository = require('../repositories/cache.repository');
const mongoService = require('./mongodb');
const consensus = require('./consensus');

const CONFIG_KEY = 'system:moderation-nightly';
const BEHAVIOR_WINDOW_DAYS = 30;
const ACTIVE_AFTER_RUNS = 2;

const moderationV2 = () => process.env.MODERATION_V2 === 'true';

// Compact projection for whole-catalog passes. Hauling whole skip
// documents off Atlas is pathologically slow on this deployment
// (measured Dec 23, 2026: ~1,500 tiny docs/sec for an _id+fullId
// projection, far slower for full documents with contributor and
// report arrays), so the backfill and the nightly job stream only
// the fields the consensus rules read. Anything that WRITES goes
// through a point refetch of the full document, never through a
// projected one.
const SEGMENT_PROJECTION = {
    fullId: 1,
    'segments.start': 1,
    'segments.end': 1,
    'segments.label': 1,
    'segments.source': 1,
    'segments.votes': 1,
    'segments.verified': 1,
    'segments.deletedAt': 1,
    'segments.quarantined': 1,
    'segments.held': 1,
    'segments.heldSeries': 1,
    'segments.seriesSkip': 1
};

async function* streamSkipDocs() {
    const col = await mongoService.getCollection('skips');
    if (!col) return;
    const cursor = col.find({}, { projection: SEGMENT_PROJECTION }).batchSize(1000);
    for await (const doc of cursor) yield doc;
}

// ---------------------------------------------------------------------------
// Source reputation (intake read)
// ---------------------------------------------------------------------------

let reputationMemo = { at: 0, bySource: new Map() };
const REPUTATION_MEMO_MS = 5 * 60 * 1000;

async function getSourceReputation(source) {
    if (!source) return null;
    if (Date.now() - reputationMemo.at >= REPUTATION_MEMO_MS) {
        try {
            const col = await mongoService.getCollection('sourceReputation');
            const docs = col ? await col.find({}).toArray() : [];
            reputationMemo = {
                at: Date.now(),
                bySource: new Map(docs.map(d => [d.source, d]))
            };
        } catch (e) {
            log.warn({ err: e.message }, 'source reputation read failed; treating as no history');
            reputationMemo = { at: Date.now(), bySource: new Map() };
        }
    }
    return reputationMemo.bySource.get(source) || null;
}

function _resetReputationMemo() {
    reputationMemo = { at: 0, bySource: new Map() };
}

// ---------------------------------------------------------------------------
// Exceptions queue
// ---------------------------------------------------------------------------

// Held segments, read live: any segment carrying the V2 hold flag
// that has not been soft-deleted. Index in the array is the queue's
// addressing, exactly like the pending queue, so the existing
// /api/admin/resolve flow (approve clears the hold, delete
// tombstones) works on these rows unchanged.
async function getHeldSegments(limit = 200) {
    const col = await mongoService.getCollection('skips');
    if (!col) return [];
    const docs = await col.aggregate([
        { $unwind: { path: '$segments', includeArrayIndex: 'segIndex' } },
        { $match: { 'segments.held': true, 'segments.deletedAt': { $exists: false } } },
        { $sort: { 'segments.heldAt': -1 } },
        { $limit: limit },
        {
            $project: {
                _id: 0,
                fullId: 1,
                index: '$segIndex',
                start: '$segments.start',
                end: '$segments.end',
                label: '$segments.label',
                source: '$segments.source',
                votes: '$segments.votes',
                verified: '$segments.verified',
                heldReason: '$segments.heldReason',
                heldAt: '$segments.heldAt',
                heldBy: '$segments.heldBy'
            }
        }
    ]).toArray();
    return docs;
}

async function getOpenConflicts(limit = 200) {
    const col = await mongoService.getCollection('moderationExceptions');
    if (!col) return [];
    return col.find({ status: 'open' })
        .sort({ updatedAt: -1 })
        .limit(limit)
        .project({ _id: 0 })
        .toArray();
}

async function getExceptions() {
    const [held, conflicts] = await Promise.all([getHeldSegments(), getOpenConflicts()]);
    return { enabled: moderationV2(), held, conflicts };
}

// Persist (or refresh) a conflict for one (episode, type) group, or
// auto-resolve a stored one that no longer conflicts. Called by the
// backfill and the nightly job.
async function recordConflict(fullId, label, analysis) {
    const col = await mongoService.getCollection('moderationExceptions');
    if (!col) return;
    const key = { fullId, label };
    if (!analysis || !analysis.conflict) {
        await col.updateMany(
            { ...key, status: 'open' },
            { $set: { status: 'auto-resolved', updatedAt: new Date() } }
        );
        return;
    }
    const shape = (c) => ({
        medianStart: c.medianStart,
        medianEnd: c.medianEnd,
        sources: c.sources,
        sourceCount: c.sourceCount,
        votes: c.votes,
        verified: c.verified,
        support: c.support,
        segments: c.segments.map(s => ({
            start: s.start, end: s.end, source: s.source || 'community',
            votes: s.votes || 0, verified: !!s.verified
        }))
    });
    await col.updateOne(
        key,
        {
            $set: {
                status: 'open',
                updatedAt: new Date(),
                clusters: analysis.clusters.map(shape)
            },
            $setOnInsert: { createdAt: new Date() }
        },
        { upsert: true }
    );
}

// Owner picks the winning cluster of a conflict: its segments are
// verified, every other live segment of the group is held as the
// loser, and the stored exception is marked resolved. `keep` is the
// cluster's { medianStart, medianEnd } as shown in the queue.
async function resolveConflict({ fullId, label, keep }) {
    const doc = await skipRepository.findByFullId(fullId);
    if (!doc || !Array.isArray(doc.segments)) return { ok: false, error: 'episode not found' };
    const groupIndexes = [];
    doc.segments.forEach((seg, index) => {
        if (consensus.isLiveSegment(seg) && (seg.label || 'Intro') === label) {
            groupIndexes.push(index);
        }
    });
    if (!groupIndexes.length) return { ok: false, error: 'no live segments for that type' };

    const analysis = consensus.analyzeGroup(groupIndexes.map(i => doc.segments[i]));
    const kept = analysis.clusters.find(c =>
        Math.abs(c.medianStart - keep.medianStart) <= consensus.CLUSTER_TOLERANCE_SEC &&
        Math.abs(c.medianEnd - keep.medianEnd) <= consensus.CLUSTER_TOLERANCE_SEC);
    if (!kept) return { ok: false, error: 'cluster not found (data changed since the queue loaded)' };

    const keptSet = new Set(kept.segments);
    let verifiedCount = 0;
    let heldCount = 0;
    for (const index of groupIndexes) {
        const seg = doc.segments[index];
        if (keptSet.has(seg)) {
            seg.verified = true;
            if (seg.held) { delete seg.held; delete seg.heldReason; }
            verifiedCount++;
        } else {
            seg.held = true;
            seg.heldReason = 'conflict-loser';
            seg.heldAt = new Date().toISOString();
            seg.heldBy = 'admin-conflict';
            heldCount++;
        }
    }
    await skipRepository.updateSegments(fullId, doc.segments);

    const col = await mongoService.getCollection('moderationExceptions');
    if (col) {
        await col.updateMany(
            { fullId, label, status: 'open' },
            { $set: { status: 'resolved', updatedAt: new Date() } }
        );
    }
    // Re-bake the episode so catalog reads reflect the pick at once.
    try {
        await require('./skip-service').refreshCatalogEpisode(fullId);
    } catch (e) {
        log.warn({ err: e.message, fullId }, 'catalog refresh after conflict resolve failed');
    }
    return { ok: true, verifiedCount, heldCount };
}

// ---------------------------------------------------------------------------
// Nightly job
// ---------------------------------------------------------------------------

async function audit(entry) {
    try {
        const col = await mongoService.getCollection('moderationAudit');
        if (col) await col.insertOne({ ts: new Date(), actor: 'moderation-nightly', ...entry });
    } catch (e) {
        log.error({ err: e.message }, 'moderationAudit insert failed');
    }
    log.info(entry, 'moderation-nightly action');
}

async function loadNightlyConfig() {
    const stored = await cacheRepository.getCache(CONFIG_KEY).catch(() => null);
    return {
        runsCompleted: 0,
        activeAfterRuns: ACTIVE_AFTER_RUNS,
        thresholds: {
            minServes: consensus.BEHAVIOR_MIN_SERVES,
            maxSkipRate: consensus.BEHAVIOR_MAX_SKIP_RATE
        },
        ...(stored || {})
    };
}

// Behavior pass: plays and skips per episode over the window,
// attributed to the segment type serving won for that episode.
// Events carry no seek-back type or signal anywhere in the stream
// (checked again each run), so that spec rule stays noted as
// unavailable rather than silently assumed.
async function behaviorPass(mode, thresholds) {
    const eventsCol = await mongoService.getCollection('events');
    const since = new Date(Date.now() - BEHAVIOR_WINDOW_DAYS * 86400000);

    const seekBackCount = await eventsCol.countDocuments({
        $or: [{ type: 'seek-back' }, { signal: 'seek-back' }, { signal: 'seekback' }]
    }).catch(() => 0);

    const playsRows = await eventsCol.aggregate([
        { $match: { type: 'play', ts: { $gte: since }, videoId: { $ne: null } } },
        { $group: { _id: '$videoId', plays: { $sum: 1 } } }
    ]).toArray();
    const skipRows = await eventsCol.aggregate([
        { $match: { type: 'skip', ts: { $gte: since }, videoId: { $ne: null }, segmentType: { $ne: null } } },
        { $group: { _id: { videoId: '$videoId', segmentType: '$segmentType' }, skips: { $sum: 1 } } }
    ]).toArray();
    const skipsByKey = new Map(skipRows.map(r => [`${r._id.videoId}|${r._id.segmentType}`, r.skips]));

    const entries = [];
    for (const row of playsRows) {
        // Only episodes at or above the serve threshold can ever be
        // flagged; fetching a document per played episode would turn
        // the nightly into thousands of point queries for nothing.
        if (row.plays < thresholds.minServes) continue;
        const fullId = row._id;
        const doc = await skipRepository.findByFullId(fullId);
        if (!doc || !Array.isArray(doc.segments)) continue;
        const live = doc.segments.filter(consensus.isLiveSegment);
        if (!live.length) continue;
        const types = [...new Set(live.map(s => s.label || 'Intro'))];
        for (const label of types) {
            const skips = skipsByKey.get(`${fullId}|${label}`) || 0;
            entries.push({ key: `${fullId}|${label}`, fullId, label, serves: row.plays, skips });
        }
    }

    const flagged = consensus.behaviorFlags(entries, thresholds);
    const acted = [];
    if (mode === 'active') {
        for (const flag of flagged) {
            const doc = await skipRepository.findByFullId(flag.fullId);
            if (!doc || !Array.isArray(doc.segments)) continue;
            const liveWithId = doc.segments.map(s => ({ ...s, videoId: flag.fullId }));
            const served = new Set(
                consensus.selectServedSegments(liveWithId.filter(consensus.isLiveSegment))
                    .filter(s => (s.label || 'Intro') === flag.label)
            );
            let changed = false;
            doc.segments.forEach((seg, index) => {
                const probe = liveWithId[index];
                if (!served.has(probe) || !consensus.isLiveSegment(seg)) return;
                seg.verified = false;
                seg.held = true;
                seg.heldReason = 'behavior:low-skip-rate';
                seg.heldAt = new Date().toISOString();
                seg.heldBy = 'moderation-nightly';
                changed = true;
            });
            if (changed) {
                await skipRepository.updateSegments(flag.fullId, doc.segments);
                await audit({
                    ruleId: 'behavior-low-skip-rate', action: 'demote-hold',
                    fullId: flag.fullId, label: flag.label,
                    serves: flag.serves, skips: flag.skips,
                    skipRate: Math.round(flag.skipRate * 10000) / 10000
                });
                try {
                    await require('./skip-service').refreshCatalogEpisode(flag.fullId);
                } catch { /* read path still gates; bake catches up */ }
                acted.push(flag.key);
            }
        }
    }
    return {
        seekBack: seekBackCount > 0 ? 'available' : 'unavailable — no seek-back events exist in the event stream; rule skipped per spec',
        episodesWithPlays: playsRows.length,
        candidates: flagged.map(f => ({
            fullId: f.fullId, label: f.label,
            serves: f.serves, skips: f.skips,
            skipRate: Math.round(f.skipRate * 10000) / 10000
        })),
        actedOn: acted
    };
}

// Reputation + conflict resurfacing share one pass over the catalog
// (streamed projection — see streamSkipDocs).
async function reputationAndConflictsPass() {
    const docs = [];
    for await (const doc of streamSkipDocs()) docs.push(doc);
    let reputation = consensus.tallyReputation(docs);
    // Absence assertions (arm109) are reputation evidence for
    // their source in the same tally: approved-and-standing
    // counts as agreement, rejected or superseded counts against.
    // Merged by source before the write so a source's stored
    // rate reflects both kinds of submission.
    try {
        const absences = await absenceRepository.findResolved();
        const absenceTally = consensus.tallyAbsenceReputation(absences);
        if (absenceTally.length) {
            const bySource = new Map(reputation.map(e => [e.source, { ...e }]));
            for (const a of absenceTally) {
                const cur = bySource.get(a.source) || { source: a.source, total: 0, agreed: 0 };
                cur.total += a.total;
                cur.agreed += a.agreed;
                bySource.set(a.source, cur);
            }
            reputation = [...bySource.values()]
                .map(e => ({ ...e, agreement: e.total ? Math.round((e.agreed / e.total) * 10000) / 10000 : null }))
                .sort((a, b) => b.total - a.total);
        }
    } catch (e) {
        log.warn({ err: e.message }, 'Absence reputation merge failed; writing segment reputation only');
    }
    const repCol = await mongoService.getCollection('sourceReputation');
    if (repCol) {
        for (const entry of reputation) {
            await repCol.updateOne(
                { source: entry.source },
                { $set: { ...entry, updatedAt: new Date() } },
                { upsert: true }
            );
        }
    }
    _resetReputationMemo();

    let conflictsFound = 0;
    // Only stored-open conflicts need an auto-resolve write when they
    // stop conflicting; scanning every group must not mean a write
    // per group.
    const openBefore = new Set((await getOpenConflicts(100000)).map(c => `${c.fullId}|${c.label}`));
    for (const doc of docs) {
        if (!doc || !Array.isArray(doc.segments)) continue;
        const byLabel = new Map();
        for (const seg of doc.segments) {
            if (!consensus.isLiveSegment(seg) || seg.held) continue;
            const label = seg.label || 'Intro';
            if (!byLabel.has(label)) byLabel.set(label, []);
            byLabel.get(label).push(seg);
        }
        for (const [label, group] of byLabel) {
            if (group.length < 2) continue;
            const analysis = consensus.analyzeGroup(group);
            if (analysis.conflict) {
                conflictsFound++;
                await recordConflict(doc.fullId, label, analysis);
            } else if (openBefore.has(`${doc.fullId}|${label}`)) {
                await recordConflict(doc.fullId, label, null);
            }
        }
    }
    return { reputation, conflictsFound, docsScanned: docs.length };
}

async function runNightly() {
    const config = await loadNightlyConfig();
    const mode = config.runsCompleted >= config.activeAfterRuns ? 'active' : 'report';
    const startedAt = new Date();

    const behavior = await behaviorPass(mode, config.thresholds);
    const { reputation, conflictsFound, docsScanned } = await reputationAndConflictsPass();

    const report = {
        ts: startedAt,
        runNumber: config.runsCompleted + 1,
        mode,
        modeNote: mode === 'report'
            ? `report-only run ${config.runsCompleted + 1} of ${config.activeAfterRuns}; behavior demotions activate on run ${config.activeAfterRuns + 1}`
            : 'active: behavior demotions are live',
        thresholds: config.thresholds,
        behavior,
        reputation,
        conflictsFound,
        docsScanned
    };

    const reportsCol = await mongoService.getCollection('moderationNightlyReports');
    if (reportsCol) await reportsCol.insertOne(report);
    await cacheRepository.setCache(CONFIG_KEY, {
        ...config,
        runsCompleted: config.runsCompleted + 1,
        lastRunAt: startedAt.toISOString(),
        lastMode: mode
    });
    log.info({ runNumber: report.runNumber, mode, candidates: behavior.candidates.length, conflictsFound }, 'moderation nightly complete');
    return report;
}

module.exports = {
    moderationV2,
    streamSkipDocs,
    SEGMENT_PROJECTION,
    getSourceReputation,
    getExceptions,
    getHeldSegments,
    getOpenConflicts,
    recordConflict,
    resolveConflict,
    runNightly,
    loadNightlyConfig,
    _resetReputationMemo
};
