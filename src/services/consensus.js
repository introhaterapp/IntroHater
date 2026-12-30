// Moderation V2 — consensus engine (SPEC: ~/workspace/introhater-moderation/SPEC.md).
//
// Pure functions only: no database, no I/O. Everything the automated
// quality-moderation system decides is computed here so the rules are
// unit-testable and shared verbatim by the read path (skip-service),
// the backfill, and the nightly job. One exception by design:
// triageForSegment (bottom of this file) decides NOTHING; it only
// orders the admin pending queue for display.
//
// The incident this exists for (Dec 23, 2026): Stranger Things S4E1
// served a single bad upstream import (intro 75-165, individually
// flagged verified) while three correct verified imports agreeing at
// 530-580 sat in the same episode document unserved, because the baked
// catalog entry contained only the bad segment. Under these rules a
// cluster earns trust from AGREEMENT (independent sources, or votes),
// never from one segment's own verified flag, and a lone segment can
// never shadow an agreeing cluster at serve time.

// Two segments belong to the same cluster when BOTH boundaries sit
// within this many seconds of the cluster's running median.
const CLUSTER_TOLERANCE_SEC = 10;
// A cluster is verified when it holds segments from at least this
// many distinct sources...
const VERIFIED_MIN_SOURCES = 2;
// ...or its best segment carries at least this many net votes.
const VERIFIED_MIN_VOTES = 3;
// Intake sanity bounds (spec section 2). Deliberately wide.
const INTRO_MIN_DURATION = 3;
const INTRO_MAX_DURATION = 240;
const RECAP_MAX_START = 60;
const CREDITS_MIN_RUNTIME_FRACTION = 0.7;
const END_RUNTIME_SLACK = 5;
// Nightly behavior thresholds (spec section 3, starting values).
const BEHAVIOR_MIN_SERVES = 50;
const BEHAVIOR_MAX_SKIP_RATE = 0.10;
// Source reputation (spec section 4): below this agreement rate over
// at least this many segments, a source's new intake is held.
const REPUTATION_MIN_SEGMENTS = 20;
const REPUTATION_MIN_AGREEMENT = 0.5;

function median(nums) {
    if (!nums.length) return 0;
    const sorted = [...nums].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function sourceOf(seg) {
    return typeof seg.source === 'string' && seg.source ? seg.source : 'community';
}

function votesOf(seg) {
    return typeof seg.votes === 'number' && Number.isFinite(seg.votes) ? seg.votes : 0;
}

// Cluster one (episode, type) group. Segments are visited in start
// order; each joins the first cluster whose running median start AND
// end are both within tolerance, otherwise it starts a new cluster.
// Returns raw member arrays (cluster summaries come from
// summarizeCluster).
function clusterSegments(segments) {
    const sorted = [...(segments || [])].sort((a, b) => (a.start - b.start) || (a.end - b.end));
    const clusters = [];
    for (const seg of sorted) {
        let placed = false;
        for (const cluster of clusters) {
            const medStart = median(cluster.map(s => s.start));
            const medEnd = median(cluster.map(s => s.end));
            if (Math.abs(seg.start - medStart) <= CLUSTER_TOLERANCE_SEC &&
                Math.abs(seg.end - medEnd) <= CLUSTER_TOLERANCE_SEC) {
                cluster.push(seg);
                placed = true;
                break;
            }
        }
        if (!placed) clusters.push([seg]);
    }
    return clusters;
}

function summarizeCluster(members) {
    const sources = [...new Set(members.map(sourceOf))];
    const votes = members.reduce((sum, s) => sum + votesOf(s), 0);
    const bestVotes = members.reduce((max, s) => Math.max(max, votesOf(s)), -Infinity);
    const verified = sources.length >= VERIFIED_MIN_SOURCES || bestVotes >= VERIFIED_MIN_VOTES;
    return {
        segments: members,
        sources,
        sourceCount: sources.length,
        votes,
        bestVotes,
        verified,
        // Support: distinct sources dominate, net votes break ties.
        support: sources.length * 100 + votes,
        medianStart: median(members.map(s => s.start)),
        medianEnd: median(members.map(s => s.end))
    };
}

// Full picture for one (episode, type) group: clusters ranked by
// support (`winner` here is the support leader, used for conflict
// ranking and display; what serving actually picks is
// selectServedForGroup's business), and whether the group is a
// conflict (a runner-up with real support that disagrees: the kind
// of case the owner should see in the exceptions queue).
function analyzeGroup(segments) {
    const clusters = clusterSegments(segments)
        .map(summarizeCluster)
        .sort((a, b) => b.support - a.support);
    const winner = clusters[0] || null;
    const runnerUp = clusters[1] || null;
    const conflict = !!(winner && runnerUp &&
        (runnerUp.verified || runnerUp.segments.length >= 2 || runnerUp.votes >= 2));
    return { clusters, winner, runnerUp, conflict };
}

// What serving may use from one (episode, type) group (spec
// section 1, applied literally):
//   - a verified cluster exists  -> only the top verified cluster
//   - exactly one cluster exists -> that cluster, verified or not
//     (a lone unverified segment serves only when no other cluster
//     exists for the (episode, type) at all: coverage)
//   - several clusters, none verified -> NOTHING serves for the
//     group. There is no consensus to trust, and serving the
//     top-by-support guess would let an unverified cluster shadow
//     its rivals on support arithmetic alone. The group surfaces
//     in the exceptions queue as a conflict when the runner-up has
//     real support, so the owner can pick a winner there.
function selectServedForGroup(segments) {
    const { clusters, conflict } = analyzeGroup(segments);
    if (!clusters.length) return { served: [], winner: null, clusters, conflict: false };
    const verified = clusters.filter(c => c.verified);
    if (verified.length) {
        return { served: verified[0].segments, winner: verified[0], clusters, conflict };
    }
    if (clusters.length === 1) {
        return { served: clusters[0].segments, winner: clusters[0], clusters, conflict };
    }
    return { served: [], winner: null, clusters, conflict };
}

// Group a mixed segment list by (videoId, label) and apply
// selectServedForGroup per group. Segments must carry videoId when
// the list spans episodes (the read path attaches it); a list from a
// single episode document groups by label alone.
function groupKey(seg) {
    return `${seg.videoId || ''}|${seg.label || 'Intro'}`;
}

function selectServedSegments(segments) {
    if (!segments || !segments.length) return [];
    const groups = new Map();
    for (const seg of segments) {
        const key = groupKey(seg);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(seg);
    }
    const served = [];
    for (const group of groups.values()) {
        served.push(...selectServedForGroup(group).served);
    }
    return served;
}

// Intake sanity (spec section 2). Returns a heldReason string or
// null. `runtime` is the episode runtime in seconds when the caller
// knows it (most callers do not; the runtime-dependent rules are
// armed and apply whenever a runtime is supplied).
function sanityViolation(seg, runtime) {
    if (!seg || typeof seg.start !== 'number' || typeof seg.end !== 'number') return 'sanity:malformed';
    if (!(seg.end > seg.start)) return 'sanity:inverted';
    const label = String(seg.label || 'Intro').toLowerCase();
    const duration = seg.end - seg.start;
    if (label === 'intro' && (duration < INTRO_MIN_DURATION || duration > INTRO_MAX_DURATION)) {
        return 'sanity:intro-duration';
    }
    if (label === 'recap' && seg.start > RECAP_MAX_START) return 'sanity:recap-start';
    if (runtime != null && Number.isFinite(runtime) && runtime > 0) {
        if (label === 'credits' && seg.start < CREDITS_MIN_RUNTIME_FRACTION * runtime) {
            return 'sanity:credits-start';
        }
        if (seg.end > runtime + END_RUNTIME_SLACK) return 'sanity:end-beyond-runtime';
    }
    return null;
}

// Is this segment part of the live moderation surface at all?
// (Mirrors skip-service's visibility rules without importing it.)
function isLiveSegment(seg) {
    return !!(seg && !seg.deletedAt && !seg.quarantined);
}

// Source reputation tally (spec section 4), pure over skip docs.
// A segment "agrees" when its cluster is the winning cluster for its
// (episode, type) group: the cluster serving would pick under
// selectServedForGroup. When no cluster wins (several unverified
// clusters), no segment in the group agrees. Held segments still
// count: reputation is about the source's aim, not about hold state.
function tallyReputation(docs) {
    const tally = new Map();
    const bump = (source, agreed) => {
        if (!tally.has(source)) tally.set(source, { source, total: 0, agreed: 0 });
        const entry = tally.get(source);
        entry.total++;
        if (agreed) entry.agreed++;
    };
    for (const doc of docs || []) {
        if (!doc || !Array.isArray(doc.segments)) continue;
        const groups = new Map();
        doc.segments.forEach((seg, index) => {
            if (!isLiveSegment(seg)) return;
            const key = seg.label || 'Intro';
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push({ seg, index });
        });
        for (const group of groups.values()) {
            const { winner } = selectServedForGroup(group.map(g => g.seg));
            const winnerSet = new Set(winner ? winner.segments : []);
            for (const { seg } of group) bump(sourceOf(seg), winnerSet.has(seg));
        }
    }
    return [...tally.values()].map(entry => ({
        ...entry,
        agreement: entry.total ? Math.round((entry.agreed / entry.total) * 10000) / 10000 : null
    })).sort((a, b) => b.total - a.total);
}

// Nightly behavior rule (spec section 3), pure: entries are
// { key, serves, skips } and the flagged ones are those served at
// least `minServes` times whose skip rate falls below `maxSkipRate`.
function behaviorFlags(entries, thresholds = {}) {
    const minServes = thresholds.minServes ?? BEHAVIOR_MIN_SERVES;
    const maxSkipRate = thresholds.maxSkipRate ?? BEHAVIOR_MAX_SKIP_RATE;
    return (entries || [])
        .map(e => ({ ...e, skipRate: e.serves > 0 ? e.skips / e.serves : null }))
        .filter(e => e.serves >= minServes && e.skipRate !== null && e.skipRate < maxSkipRate);
}

// ---------------------------------------------------------------------------
// Community-signal triage (arm106): DISPLAY ORDER ONLY for the admin
// pending queue. This score never feeds serving, verification, or
// any threshold in this file; it exists so a human working a very
// large backlog sees the few items carrying real evidence first.
//
// The ballot signal alone cannot order the queue: every submission
// starts at votes 1 (the submitter's implicit vote) and per-voter
// ballots on pending items are rare, so nearly the whole backlog
// would tie. The score therefore combines, per pending segment:
//
//   score = ballotNet + agreeing + 2*verifiedAgreeing
//           + reputation - 2*reports
//
//   ballotNet        sum of the segment's per-voter ballots
//                    (seg.voters, +1/-1 each). The automatic +1 in
//                    seg.votes is NOT a ballot: an unexamined
//                    submission nets 0.
//   agreeing         other segments in the same consensus cluster
//                    (same episode doc, same label, clusterSegments
//                    above; soft-deleted segments never count).
//                    Independent timings landing on the same intro
//                    are the strongest signal this project has.
//   verifiedAgreeing the verified subset of `agreeing`, counted
//                    double: agreement with an already-trusted
//                    timing is stronger evidence than agreement
//                    between two unexamined ones.
//   reputation       the segment source's stored nightly agreement
//                    rate mapped to -2..+2 as
//                    round((agreement - 0.5) * 4), but only once the
//                    source has at least REPUTATION_MIN_SEGMENTS
//                    segments of evidence (the same bar intake uses
//                    before it holds a source's submissions);
//                    below the bar, or with no stored reputation,
//                    the adjustment is 0.
//   reports          seg.reportCount, at -2 each: a segment users
//                    bothered to report sinks.
//
// Most of the backlog ties at or near 0 and keeps its newest-first
// order within the tie (the caller sorts score desc, then
// createdAt desc); the score's job is to float the few hundred
// evidence-carrying items to the top, and it strengthens on its own
// as ballots accumulate.
// ---------------------------------------------------------------------------

function ballotNetOf(seg) {
    if (!Array.isArray(seg.voters)) return 0;
    return seg.voters.reduce((sum, v) => sum + (v && typeof v.value === 'number' && Number.isFinite(v.value) ? v.value : 0), 0);
}

function reputationAdjustment(entry) {
    if (!entry) return 0;
    const total = typeof entry.total === 'number' && Number.isFinite(entry.total) ? entry.total : 0;
    const agreement = typeof entry.agreement === 'number' && Number.isFinite(entry.agreement) ? entry.agreement : null;
    if (total < REPUTATION_MIN_SEGMENTS || agreement === null) return 0;
    return Math.round((agreement - 0.5) * 4);
}

// Triage for one segment of an episode document. `docSegments` is
// the document's full segment array (the segment itself must be one
// of its entries, by reference, for cluster membership to resolve);
// `reputationEntry` is the stored sourceReputation doc for the
// segment's source, or null. Returns the score plus every component,
// so the admin UI can show WHY an item sits where it sits.
function triageForSegment(seg, docSegments, reputationEntry) {
    const label = (seg && seg.label) || 'Intro';
    const group = (docSegments || []).filter(s =>
        s && !s.deletedAt && (s.label || 'Intro') === label);
    let agreeing = 0;
    let verifiedAgreeing = 0;
    if (group.includes(seg)) {
        const mine = clusterSegments(group).find(c => c.includes(seg));
        if (mine) {
            for (const other of mine) {
                if (other === seg) continue;
                agreeing++;
                if (other.verified) verifiedAgreeing++;
            }
        }
    }
    const ballotNet = ballotNetOf(seg);
    const ballots = Array.isArray(seg.voters) ? seg.voters.length : 0;
    const reputation = reputationAdjustment(reputationEntry);
    const reports = typeof seg.reportCount === 'number' && Number.isFinite(seg.reportCount) ? seg.reportCount : 0;
    const score = ballotNet + agreeing + 2 * verifiedAgreeing + reputation - 2 * reports;
    return {
        score,
        ballotNet,
        ballots,
        votes: votesOf(seg),
        agreeing,
        verifiedAgreeing,
        reputation,
        reports
    };
}

// ---------------------------------------------------------------------------
// Serve info (arm107): the two fields the public read endpoints add
// to every served segment — submissionCount and confidence. Unlike
// the triage score above, these ARE part of the public API contract;
// clients use them to weigh candidate timings against other sources
// instead of approximating confidence with their own heuristics.
//
//   submissionCount  the size of the segment's consensus cluster:
//                    how many stored submissions agree on this
//                    timing (same episode doc, same label, the
//                    clusterSegments rule above; soft-deleted
//                    segments never count). Minimum 1: the segment
//                    itself.
//   confidence       a 0..1 score, two decimals, computed from the
//                    segment's stored fields only:
//
//     confidence = clamp(
//         0.5                                   lone unverified base
//       + 0.2   if the segment is verified
//       + clamp(0.05 * ballotNet, -0.2, +0.2)   per-voter ballots
//       + min(0.05 * (submissionCount - 1), 0.25)
//                                               cluster agreement
//       - 0.1 * reportCount                     user reports
//     , 0, 1)
//
// ballotNet is the triage definition (sum of seg.voters values; the
// automatic +1 in seg.votes is not a ballot). Pure function of the
// segment and its cluster, like everything else in this file.
// ---------------------------------------------------------------------------

function serveInfoForSegment(seg, cluster) {
    // `cluster` is the cluster this segment represents: its stored
    // peers including itself when the caller clusters the segment's
    // own document, or the stored cluster a served (merged) segment
    // was matched to. Only its size is used.
    const members = Array.isArray(cluster) && cluster.length ? cluster : [seg];
    const submissionCount = Math.max(1, members.length);
    const ballotNet = ballotNetOf(seg);
    const reports = typeof seg.reportCount === 'number' && Number.isFinite(seg.reportCount) ? seg.reportCount : 0;
    const raw = 0.5
        + (seg.verified ? 0.2 : 0)
        + Math.max(-0.2, Math.min(0.2, 0.05 * ballotNet))
        + Math.min(0.05 * (submissionCount - 1), 0.25)
        - 0.1 * reports;
    const confidence = Math.round(Math.max(0, Math.min(1, raw)) * 100) / 100;
    return { confidence, submissionCount };
}

// Absence-assertion reputation (arm109): resolved assertions are
// reputation evidence for their source, tallied in the same shape
// as tallyReputation so the nightly pass can merge the two by
// source. An assertion the moderator approved and that still
// stands counts as agreement; one the moderator rejected, or one
// a verified segment later superseded (the claim was wrong),
// counts against. Pending assertions are not evidence yet.
function tallyAbsenceReputation(absences) {
    const tally = new Map();
    const bump = (source, agreed) => {
        if (!source) return;
        if (!tally.has(source)) tally.set(source, { source, total: 0, agreed: 0 });
        const entry = tally.get(source);
        entry.total++;
        if (agreed) entry.agreed++;
    };
    for (const a of absences || []) {
        if (!a || !a.source) continue;
        if (a.status === 'approved') bump(a.source, true);
        else if (a.status === 'rejected' || a.status === 'superseded') bump(a.source, false);
    }
    return [...tally.values()].map(entry => ({
        ...entry,
        agreement: entry.total ? Math.round((entry.agreed / entry.total) * 10000) / 10000 : null
    })).sort((a, b) => b.total - a.total);
}

module.exports = {
    CLUSTER_TOLERANCE_SEC,
    VERIFIED_MIN_SOURCES,
    VERIFIED_MIN_VOTES,
    BEHAVIOR_MIN_SERVES,
    BEHAVIOR_MAX_SKIP_RATE,
    REPUTATION_MIN_SEGMENTS,
    REPUTATION_MIN_AGREEMENT,
    median,
    sourceOf,
    clusterSegments,
    summarizeCluster,
    analyzeGroup,
    selectServedForGroup,
    selectServedSegments,
    sanityViolation,
    isLiveSegment,
    tallyReputation,
    tallyAbsenceReputation,
    behaviorFlags,
    triageForSegment,
    serveInfoForSegment
};
