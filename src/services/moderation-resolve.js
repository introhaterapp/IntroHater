// Moderation V2 — policy resolution pass (POLICY:
// ~/workspace/introhater-moderation/POLICY.md). The owner delegated
// the exceptions queue on Dec 23, 2026 ("YOU just moderate the
// stuff... It's now your job"), so this pass resolves what the queue
// holds under the written policy, and leaves the rest queued:
//
//   Conflicts — resolve for a cluster when its support is at least
//   2x the runner-up's, when exactly one of the top two clusters is
//   backed by a source at >= 85% agreement in the latest nightly
//   reputation report, or when the top two clusters overlap by more
//   than half the smaller span (they substantially agree; the higher
//   support wins). Anything else is genuinely ambiguous and stays.
//
//   Held segments — reject the impossible (duration < 1s or > 600s,
//   start >= end) and the redundant (a serving segment of the same
//   episode and type within 10 seconds); approve a segment that is
//   the only candidate for its episode and type and is plausibly
//   placed per the policy's per-label bounds. Anything else stays
//   held.
//
// Actions go through the existing flows only: moderation-v2's
// resolveConflict (the service behind POST
// /api/admin/exceptions/resolve-conflict) and skip-service's
// resolveModerationBulk (the service behind POST /api/admin/resolve;
// approve releases the hold, delete tombstones). Every action is
// written to moderationAudit with actor 'moderation-resolve', and
// the pass counts are attached to the latest nightly report as its
// `resolution` section, per the policy's reporting rule.
//
// The decision functions (decideConflict / decideHeld) are pure and
// unit-tested; the pass around them only wires them to the database.

const log = require('../utils/logger').child({ component: '[ModerationResolve]' });
const consensus = require('./consensus');
const moderationV2 = require('./moderation-v2');
const skipRepository = require('../repositories/skip.repository');
const mongoService = require('./mongodb');

// Policy constants (POLICY.md).
const SUPPORT_RATIO = 2;               // winner support >= 2x runner-up
const TRUSTED_AGREEMENT = 0.85;        // "85 percent agreement or better"
const OVERLAP_FRACTION = 0.5;          // overlap > half the smaller span
const REDUNDANT_TOLERANCE_SEC = consensus.CLUSTER_TOLERANCE_SEC; // 10s
const IMPOSSIBLE_MIN_DURATION = 1;
const IMPOSSIBLE_MAX_DURATION = 600;
const APPROVE_BOUNDS = {
    intro: { minDuration: 3, maxDuration: 240, maxStartFraction: 0.25 },
    recap: { minDuration: 5, maxDuration: 180 },
    credits: { minStartFraction: 0.7 },
    outro: { minStartFraction: 0.7 }
};

// ---------------------------------------------------------------------------
// Pure policy
// ---------------------------------------------------------------------------

// Sources at or above the policy's trust agreement in the latest
// nightly reputation report. Entries with no agreement (no segments)
// never confer trust.
function trustedSources(reputation) {
    const trusted = new Set();
    for (const entry of reputation || []) {
        if (entry && typeof entry.agreement === 'number' && entry.agreement >= TRUSTED_AGREEMENT) {
            trusted.add(entry.source);
        }
    }
    return trusted;
}

function clusterHasTrustedBacking(cluster, trusted) {
    return (cluster.sources || []).some(s => trusted.has(s));
}

// decideConflict(clusters, trusted): clusters are consensus
// summaries ranked by support (analyzeGroup output). Returns
// { action: 'resolve', keep, rule } or { action: 'leave', rule }.
function decideConflict(clusters, trusted) {
    if (!clusters || clusters.length < 2) return { action: 'leave', rule: 'conflict-stale' };
    const [winner, runnerUp] = clusters;

    if (winner.support >= SUPPORT_RATIO * runnerUp.support) {
        return { action: 'resolve', keep: winner, rule: 'conflict-support-2x' };
    }

    const winnerBacked = clusterHasTrustedBacking(winner, trusted);
    const runnerBacked = clusterHasTrustedBacking(runnerUp, trusted);
    if (winnerBacked !== runnerBacked) {
        return { action: 'resolve', keep: winnerBacked ? winner : runnerUp, rule: 'conflict-reputation' };
    }

    const overlap = Math.max(0,
        Math.min(winner.medianEnd, runnerUp.medianEnd) -
        Math.max(winner.medianStart, runnerUp.medianStart));
    const minSpan = Math.min(
        winner.medianEnd - winner.medianStart,
        runnerUp.medianEnd - runnerUp.medianStart);
    if (minSpan > 0 && overlap > OVERLAP_FRACTION * minSpan) {
        return { action: 'resolve', keep: winner, rule: 'conflict-overlap' };
    }

    return { action: 'leave', rule: 'conflict-ambiguous' };
}

// decideHeld(seg, ctx): ctx is {
//   liveGroupCount — live segments of this episode+label, held or not
//   serving        — segments serving for the group today (consensus
//                    pick over the live, non-held segments)
//   runtime        — episode runtime in seconds, or null when unknown
//                    (no runtime is stored anywhere today, so the
//                    policy's runtime clauses are dormant until a
//                    caller can supply one; see POLICY.md)
// }
function decideHeld(seg, ctx) {
    const duration = seg.end - seg.start;
    if (!(seg.end > seg.start) || duration < IMPOSSIBLE_MIN_DURATION || duration > IMPOSSIBLE_MAX_DURATION) {
        return { action: 'reject', rule: 'held-impossible' };
    }

    const redundant = (ctx.serving || []).some(s =>
        Math.abs(s.start - seg.start) <= REDUNDANT_TOLERANCE_SEC &&
        Math.abs(s.end - seg.end) <= REDUNDANT_TOLERANCE_SEC);
    if (redundant) return { action: 'reject', rule: 'held-redundant' };

    if (ctx.liveGroupCount !== 1) return { action: 'leave', rule: 'held-has-alternatives' };

    const label = String(seg.label || 'Intro').toLowerCase();
    const bounds = APPROVE_BOUNDS[label];
    if (!bounds) return { action: 'leave', rule: 'held-no-approve-rule' };

    if (bounds.minDuration != null && (duration < bounds.minDuration || duration > bounds.maxDuration)) {
        return { action: 'leave', rule: 'held-implausible' };
    }
    if (bounds.maxStartFraction != null && ctx.runtime != null && seg.start > bounds.maxStartFraction * ctx.runtime) {
        return { action: 'leave', rule: 'held-implausible' };
    }
    if (bounds.minStartFraction != null) {
        if (ctx.runtime == null) return { action: 'leave', rule: 'held-no-runtime' };
        if (seg.start < bounds.minStartFraction * ctx.runtime) {
            return { action: 'leave', rule: 'held-implausible' };
        }
    }
    return { action: 'approve', rule: 'held-sole-plausible' };
}

// ---------------------------------------------------------------------------
// The pass
// ---------------------------------------------------------------------------

async function auditDecision(entry) {
    try {
        const col = await mongoService.getCollection('moderationAudit');
        if (col) await col.insertOne({ ts: new Date(), actor: 'moderation-resolve', ...entry });
    } catch (e) {
        log.error({ err: e.message }, 'moderationAudit insert failed');
    }
}

async function loadLatestReputation() {
    const col = await mongoService.getCollection('moderationNightlyReports');
    if (!col) return [];
    const doc = await col.find({}).sort({ ts: -1 }).limit(1).next();
    return (doc && doc.reputation) || [];
}

async function attachToNightlyReport(summary) {
    const col = await mongoService.getCollection('moderationNightlyReports');
    if (!col) return false;
    const latest = await col.find({}).sort({ ts: -1 }).limit(1).next();
    if (!latest) return false;
    await col.updateOne({ _id: latest._id }, { $set: { resolution: summary } });
    return true;
}

async function runResolve({ dryRun = false } = {}) {
    // The flows this pass drives are only safe under the production
    // flag set: approve must clear V2 holds (MODERATION_V2) and
    // delete must tombstone rather than splice (SOFT_DELETE_V2), or
    // batched array indices could move under the pass.
    if (process.env.MODERATION_V2 !== 'true' || process.env.SOFT_DELETE_V2 !== 'true') {
        throw new Error('runResolve requires MODERATION_V2=true and SOFT_DELETE_V2=true');
    }
    const skipService = require('./skip-service');

    const startedAt = new Date();
    const counts = {
        resolvedConflicts: 0, heldApproved: 0, heldRejected: 0,
        leftAmbiguous: 0, leftHeld: 0
    };
    const byRule = {};
    const actions = [];   // state-changing decisions, fully logged
    const leaves = [];    // stays-queued decisions, logged grouped
    const note = (list, entry, rule) => {
        byRule[rule] = (byRule[rule] || 0) + 1;
        list.push(entry);
    };

    const reputation = await loadLatestReputation();
    const trusted = trustedSources(reputation);

    // ---- Conflicts ------------------------------------------------------
    const openConflicts = await moderationV2.getOpenConflicts(100000);
    for (const conflict of openConflicts) {
        const { fullId, label } = conflict;
        const doc = await skipRepository.findByFullId(fullId);
        const group = doc && Array.isArray(doc.segments)
            ? doc.segments.filter(s => consensus.isLiveSegment(s) && !s.held && (s.label || 'Intro') === label)
            : [];
        let decision;
        if (group.length < 2) {
            decision = { action: 'leave', rule: 'conflict-stale' };
        } else {
            const analysis = consensus.analyzeGroup(group);
            decision = analysis.conflict
                ? decideConflict(analysis.clusters, trusted)
                : { action: 'leave', rule: 'conflict-stale' };
        }

        if (decision.action === 'resolve' && !dryRun) {
            const result = await moderationV2.resolveConflict({
                fullId, label,
                keep: { medianStart: decision.keep.medianStart, medianEnd: decision.keep.medianEnd }
            });
            if (!result.ok) {
                decision = { action: 'leave', rule: 'conflict-resolve-failed' };
            }
        }

        const entry = {
            kind: 'conflict', fullId, label,
            action: decision.action, rule: decision.rule,
            ...(decision.action === 'resolve'
                ? { keepStart: decision.keep.medianStart, keepEnd: decision.keep.medianEnd }
                : {})
        };
        if (decision.action === 'resolve') {
            counts.resolvedConflicts++;
            note(actions, entry, decision.rule);
            if (!dryRun) {
                await auditDecision({
                    ruleId: decision.rule, action: 'resolve-conflict', fullId, label,
                    keepStart: entry.keepStart, keepEnd: entry.keepEnd
                });
            }
        } else {
            counts.leftAmbiguous++;
            note(leaves, entry, decision.rule);
        }
    }

    // ---- Held segments ----------------------------------------------------
    // Read after the conflict pass, so segments held as conflict
    // losers moments ago are judged in their new state (they have a
    // serving winner now, so they stay held: correct per policy).
    const heldRows = await moderationV2.getHeldSegments(100000);
    const rowsByDoc = new Map();
    for (const row of heldRows) {
        if (!rowsByDoc.has(row.fullId)) rowsByDoc.set(row.fullId, []);
        rowsByDoc.get(row.fullId).push(row);
    }

    const approveItems = [];
    const rejectItems = [];
    const heldActions = [];
    for (const [fullId, rows] of rowsByDoc) {
        const doc = await skipRepository.findByFullId(fullId);
        if (!doc || !Array.isArray(doc.segments)) {
            for (const row of rows) {
                counts.leftHeld++;
                note(leaves, { kind: 'held', fullId, label: row.label, action: 'leave', rule: 'held-doc-missing' }, 'held-doc-missing');
            }
            continue;
        }
        const runtime = typeof doc.runtime === 'number' && doc.runtime > 0 ? doc.runtime : null;
        const ctxByLabel = new Map();
        const ctxFor = (label) => {
            if (!ctxByLabel.has(label)) {
                const liveGroup = doc.segments.filter(s =>
                    consensus.isLiveSegment(s) && (s.label || 'Intro') === label);
                const servingPool = liveGroup.filter(s => !s.held);
                const serving = consensus.selectServedForGroup(servingPool).served;
                ctxByLabel.set(label, { liveGroupCount: liveGroup.length, serving, runtime });
            }
            return ctxByLabel.get(label);
        };

        for (const row of rows) {
            const seg = doc.segments[row.index];
            if (!seg || !seg.held || seg.deletedAt) {
                counts.leftHeld++;
                note(leaves, { kind: 'held', fullId, label: row.label, action: 'leave', rule: 'held-changed' }, 'held-changed');
                continue;
            }
            const label = seg.label || 'Intro';
            const decision = decideHeld(seg, ctxFor(label));
            const entry = {
                kind: 'held', fullId, label, index: row.index,
                start: seg.start, end: seg.end,
                action: decision.action, rule: decision.rule
            };
            if (decision.action === 'approve') {
                approveItems.push({ fullId, index: row.index });
                heldActions.push(entry);
                counts.heldApproved++;
                note(actions, entry, decision.rule);
            } else if (decision.action === 'reject') {
                rejectItems.push({ fullId, index: row.index });
                heldActions.push(entry);
                counts.heldRejected++;
                note(actions, entry, decision.rule);
            } else {
                counts.leftHeld++;
                note(leaves, entry, decision.rule);
            }
        }
    }

    const warnings = [];
    if (!dryRun) {
        if (rejectItems.length) {
            const modified = await skipService.resolveModerationBulk(rejectItems, 'delete');
            if (modified < rejectItems.length) {
                warnings.push(`held reject: bulk modified ${modified} of ${rejectItems.length}`);
            }
        }
        if (approveItems.length) {
            const modified = await skipService.resolveModerationBulk(approveItems, 'approve');
            if (modified < approveItems.length) {
                warnings.push(`held approve: bulk modified ${modified} of ${approveItems.length}`);
            }
        }
        for (const entry of heldActions) {
            await auditDecision({
                ruleId: entry.rule,
                action: entry.action === 'approve' ? 'approve-held' : 'reject-held',
                fullId: entry.fullId, label: entry.label, index: entry.index,
                start: entry.start, end: entry.end
            });
        }
    }

    const summary = {
        ts: startedAt,
        dryRun,
        ...counts,
        byRule,
        trustedSources: [...trusted],
        warnings
    };
    if (!dryRun) {
        summary.attachedToNightlyReport = await attachToNightlyReport({
            ts: startedAt, ...counts, byRule
        });
    }
    log.info({ ...counts, dryRun }, 'moderation resolve pass complete');
    return { summary, actions, leaves };
}

// Render the pass as the markdown decision log (POLICY.md: every
// decision logged with the rule that fired). Actions are itemized;
// stays are grouped by rule with a sample, because the same
// ambiguous items recur nightly and itemizing them would drown the
// log in repeats.
function formatLog({ summary, actions, leaves }) {
    const lines = [];
    lines.push(`## Resolution pass — ${summary.ts.toISOString()} (${summary.dryRun ? 'dry run' : 'live'})`);
    lines.push('');
    lines.push(`Counts: conflicts resolved ${summary.resolvedConflicts}, held approved ${summary.heldApproved}, held rejected ${summary.heldRejected}, conflicts left ambiguous ${summary.leftAmbiguous}, held left ${summary.leftHeld}.`);
    lines.push(`Trusted sources (>=85% agreement, latest nightly report): ${summary.trustedSources.join(', ') || 'none'}.`);
    for (const w of summary.warnings || []) lines.push(`WARNING: ${w}`);
    lines.push('');
    lines.push('### Actions');
    if (!actions.length) lines.push('(none)');
    for (const a of actions) {
        if (a.kind === 'conflict') {
            lines.push(`- conflict ${a.fullId} ${a.label}: resolved, kept ${a.keepStart}-${a.keepEnd} — rule ${a.rule}`);
        } else {
            lines.push(`- held ${a.fullId} ${a.label} segment ${a.index} [${a.start}-${a.end}]: ${a.action === 'approve' ? 'approved' : 'rejected'} — rule ${a.rule}`);
        }
    }
    lines.push('');
    lines.push('### Left queued (grouped by rule)');
    const byRuleLeaves = new Map();
    for (const leaf of leaves) {
        if (!byRuleLeaves.has(leaf.rule)) byRuleLeaves.set(leaf.rule, []);
        byRuleLeaves.get(leaf.rule).push(leaf);
    }
    if (!byRuleLeaves.size) lines.push('(none)');
    for (const [rule, items] of byRuleLeaves) {
        const sample = items.slice(0, 10).map(i => i.fullId).join(', ');
        lines.push(`- ${rule}: ${items.length} (e.g. ${sample}${items.length > 10 ? ', ...' : ''})`);
    }
    lines.push('');
    return lines.join('\n');
}

module.exports = {
    trustedSources,
    decideConflict,
    decideHeld,
    runResolve,
    formatLog,
    TRUSTED_AGREEMENT,
    SUPPORT_RATIO
};
