// Moderation V2 — one-time backfill over the existing catalog
// (SPEC rollout step 3). Runs the consensus rules over every stored
// episode and reports, in order:
//   * how many (episode) entries change what is served,
//   * how many existing segments the sanity rules hold,
//   * how many conflicts land in the exceptions queue,
// with a spot-check sample of changed entries (before vs after,
// with sources) for a human to verify against the source data.
//
// The scan streams a COMPACT PROJECTION of the skips collection:
// hauling whole documents off Atlas is pathologically slow on this
// deployment (measured Dec 23, 2026: ~1,500 tiny docs/sec, full
// documents far slower), while the rules only need timing/source/
// vote/flag fields. The apply phase refetches the full document for
// just the episodes it is about to change (point queries), so
// nothing is ever written from projected data.
//
// With dryRun the pass computes and reports everything and writes
// nothing.

const log = require('../utils/logger').child({ component: '[ModerationBackfill]' });
const skipRepository = require('../repositories/skip.repository');
const mongoService = require('./mongodb');
const catalogService = require('./catalog');
const consensus = require('./consensus');
const moderationV2Svc = require('./moderation-v2');
const { parseFullId } = require('../utils/validate');

// Read visibility as production had it BEFORE Moderation V2: the
// Phase 0 flags as configured, quarantine, and nothing else.
function visibleBefore(segments) {
    let out = segments || [];
    if (process.env.SOFT_DELETE_V2 === 'true') out = out.filter(s => !s.deletedAt);
    if (process.env.VALIDATION_V2 === 'true') out = out.filter(s => !s.heldSeries);
    return out.filter(s => !s.quarantined);
}

function visibleAfter(segments) {
    return visibleBefore(segments).filter(s => !s.held);
}

const tuple = (s) => `${s.label || 'Intro'}:${Math.round(s.start)}-${Math.round(s.end)}`;
const tupleSet = (segments) => segments.map(tuple).sort().join(',');

async function runBackfill({ dryRun = true, spotCheckLimit = 10 } = {}) {
    // Lazy: skip-service sits above this module in the require graph.
    const { mergeSegments } = require('./skip-service');
    const report = {
        dryRun,
        docsScanned: 0,
        episodeDocs: 0,
        entriesChanged: 0,
        segmentsHeld: 0,
        holdsByReason: {},
        conflictsFound: 0,
        showsRebaked: 0,
        bakeMismatches: 0,
        orphanBakes: 0,
        spotChecks: []
    };
    const holdsPlan = new Map();   // fullId -> [{ index, reason, start, end, label }]
    const changedEpisodes = new Map(); // fullId -> { seriesId, epKey }
    // Expected bake per episode: the tuple set of the merged served
    // set, exactly what refreshCatalogEpisode would bake from the
    // raw document. Reads serve the baked entry whenever it has
    // segments, so a stale bake that disagrees with the raw
    // consensus keeps serving the wrong thing (that WAS the S4E1
    // bug) even when the raw served set itself does not change.
    const expectedBake = new Map(); // fullId -> tuple string

    let scanned = 0;
    for await (const doc of moderationV2Svc.streamSkipDocs()) {
        scanned++;
        if (scanned % 20000 === 0) log.info({ scanned }, 'backfill scan progress');
        if (!doc || !Array.isArray(doc.segments)) continue;
        report.docsScanned++;

        // 1. Sanity holds over live segments (all docs, including
        // series-level docs whose segments fan out to episodes).
        const holds = [];
        doc.segments.forEach((seg, index) => {
            if (!consensus.isLiveSegment(seg) || seg.held) return;
            const violation = consensus.sanityViolation(seg, null);
            if (violation) holds.push({ index, reason: violation });
        });
        if (holds.length) {
            report.segmentsHeld += holds.length;
            for (const h of holds) {
                report.holdsByReason[h.reason] = (report.holdsByReason[h.reason] || 0) + 1;
            }
            holdsPlan.set(doc.fullId, holds);
        }

        const parsed = parseFullId(doc.fullId);
        if (!parsed.isEpisode) continue;
        report.episodeDocs++;

        // 2. Before vs after served sets. The after-state treats the
        // freshly planned holds as held (in dry-run nothing was
        // persisted; in the apply run the flags land in phase 2 and
        // the bake in phase 3 uses the refetched full documents).
        const heldSegs = new Set(holds.map(h => doc.segments[h.index]));
        const before = visibleBefore(doc.segments);
        const afterVisible = before.filter(s => !heldSegs.has(s) && !s.held);
        const after = consensus.selectServedSegments(
            afterVisible.map(s => ({ ...s, videoId: doc.fullId })));

        // 3. Conflicts among live, unheld segments.
        const byLabel = new Map();
        for (const seg of afterVisible) {
            const label = seg.label || 'Intro';
            if (!byLabel.has(label)) byLabel.set(label, []);
            byLabel.get(label).push(seg);
        }
        for (const [label, group] of byLabel) {
            if (group.length < 2) continue;
            const analysis = consensus.analyzeGroup(group);
            if (analysis.conflict) {
                report.conflictsFound++;
                if (!dryRun) await moderationV2Svc.recordConflict(doc.fullId, label, analysis);
            }
        }

        // 4. Change detection.
        expectedBake.set(doc.fullId, tupleSet(mergeSegments(after.map(s => ({ ...s, videoId: doc.fullId })))));
        if (tupleSet(before) !== tupleSet(after)) {
            report.entriesChanged++;
            if (report.spotChecks.length < spotCheckLimit) {
                report.spotChecks.push({
                    fullId: doc.fullId,
                    before: before.map(s => ({ tuple: tuple(s), source: s.source || 'community', verified: !!s.verified })),
                    after: after.map(s => ({ tuple: tuple(s), source: s.source || 'community', verified: !!s.verified }))
                });
            }
            changedEpisodes.set(doc.fullId, {
                seriesId: parsed.seriesId,
                epKey: `${parsed.season}:${parsed.episode}`
            });
        }
    }

    // 5. Bake audit: every catalog episode entry whose baked
    // segments disagree with the expected bake joins the repair set
    // (in dry-run it is only counted). Bake entries with no raw
    // episode document behind them are orphans: counted, untouched
    // (pre-existing data state, not something this pass created).
    const bakeRepair = new Map(); // fullId -> { seriesId, epKey }
    const catalogCol = await mongoService.getCollection('catalog');
    if (catalogCol) {
        const cursor = catalogCol.find({}, { projection: { imdbId: 1, episodes: 1 } }).batchSize(200);
        for await (const show of cursor) {
            if (!show || !show.imdbId || !show.episodes) continue;
            for (const [epKey, entry] of Object.entries(show.episodes)) {
                if (!entry || !Array.isArray(entry.segments)) continue;
                const fullId = `${show.imdbId}:${epKey}`;
                const expected = expectedBake.get(fullId);
                if (expected === undefined) { report.orphanBakes++; continue; }
                if (tupleSet(entry.segments) !== expected) {
                    report.bakeMismatches++;
                    const [season, episode] = epKey.split(':');
                    bakeRepair.set(fullId, { seriesId: show.imdbId, epKey, season, episode });
                }
            }
        }
    }
    for (const [fullId, info] of bakeRepair) {
        if (!changedEpisodes.has(fullId)) changedEpisodes.set(fullId, info);
    }

    if (!dryRun) {
        // Phase 2: persist holds from refetched full documents,
        // verifying each target segment is still the segment the
        // scan saw (same index, same times) before flagging it.
        // Atlas round trips from this box run ~75ms, so the refetch
        // runs through a small worker pool: strictly sequential, the
        // first apply attempt projected to hours (796 of ~1,700 hold
        // docs in 40 minutes) and was replaced by this version
        // mid-run; the pass is idempotent, so re-running is safe.
        const refetchIds = [...new Set([...holdsPlan.keys(), ...changedEpisodes.keys()])];
        const bakeByShow = new Map();
        let processed = 0;
        const queue = [...refetchIds];
        const worker = async () => {
            while (queue.length) {
                const fullId = queue.shift();
                const doc = await skipRepository.findByFullId(fullId);
                if (doc && Array.isArray(doc.segments)) {
                    const planned = holdsPlan.get(fullId);
                    if (planned) {
                        let dirty = false;
                        for (const h of planned) {
                            const seg = doc.segments[h.index];
                            if (!seg || !consensus.isLiveSegment(seg) || seg.held) continue;
                            if (consensus.sanityViolation(seg, null) !== h.reason) continue;
                            seg.held = true;
                            seg.heldReason = h.reason;
                            seg.heldAt = new Date().toISOString();
                            seg.heldBy = 'backfill';
                            dirty = true;
                        }
                        if (dirty) await skipRepository.updateSegments(fullId, doc.segments);
                    }

                    const changed = changedEpisodes.get(fullId);
                    if (changed) {
                        const served = mergeSegments(consensus.selectServedSegments(
                            visibleAfter(doc.segments).map(s => ({ ...s, videoId: fullId }))));
                        if (!bakeByShow.has(changed.seriesId)) bakeByShow.set(changed.seriesId, {});
                        bakeByShow.get(changed.seriesId)[changed.epKey] = served;
                    }
                }
                processed++;
                if (processed % 2000 === 0) {
                    log.info({ processed, total: refetchIds.length }, 'backfill apply progress');
                }
            }
        };
        await Promise.all(Array.from({ length: 8 }, worker));
        log.info({ processed, total: refetchIds.length }, 'backfill apply refetch complete');

        // Phase 3: re-bake every changed episode's catalog entry
        // with the consensus-served set.
        for (const [seriesId, episodes] of bakeByShow) {
            try {
                await catalogService.bakeShowSegments(seriesId, episodes);
                report.showsRebaked++;
            } catch (e) {
                log.error({ err: e.message, seriesId }, 'backfill re-bake failed for show');
            }
        }
    }

    log.info({
        dryRun, docsScanned: report.docsScanned, entriesChanged: report.entriesChanged,
        segmentsHeld: report.segmentsHeld, conflictsFound: report.conflictsFound,
        bakeMismatches: report.bakeMismatches, orphanBakes: report.orphanBakes,
        showsRebaked: report.showsRebaked
    }, 'moderation backfill complete');
    return report;
}

module.exports = { runBackfill, visibleBefore, visibleAfter };
