// Episode absence assertions (arm109): "this episode has no
// intro" as a first-class, moderated claim.
//
// Segment reads have always conflated two very different answers:
// "nobody has timed an intro for this episode" and "this episode
// has no intro". Clients cannot tell them apart, so they re-ask
// forever about episodes that genuinely have nothing to skip.
// An absence assertion separates them: a contributor asserts that
// one episode has no segment of one label (Intro, Recap or
// Credits), a moderator approves or rejects the assertion in the
// same admin queue as unverified segments, and only an approved
// assertion is ever served, as a confirmed-none flag.
//
// Lifecycle and trust, mirroring segment submissions:
// - an assertion lands 'pending' with the submitter's identity
//   and the same provenance class a segment from that identity
//   would carry; it creates no segment and serves nothing;
// - a moderator approves (the flag goes live) or deletes
//   (rejected) it from the admin queue;
// - a verified segment for the same episode and label supersedes
//   the assertion: moderation approval and trusted intake mark it
//   'superseded' at write time, and every read surface ALSO
//   re-checks at read time, so a flag is never served for a label
//   that has a verified segment, whichever path verified it;
// - resolved assertions feed the nightly source-reputation tally
//   exactly like segments do (approved and standing counts as
//   agreement; rejected or superseded counts against), keyed by
//   the same provenance class (see consensus.tallyAbsenceReputation
//   and moderation-v2's reputation pass).
//
// Wire shape (documented in the API docs): POST /api/v1/segments
// with { videoId, absent: true, label } and no start/end. The
// read surface is GET /api/v1/segments/:videoId/absence plus the
// per-episode payloads (see getApprovedAbsences and the shows
// episodes builder in routes/v1.js).

const absenceRepository = require('../repositories/absence.repository');
const skipRepository = require('../repositories/skip.repository');
const { parseFullId } = require('../utils/validate');
const log = require('../utils/logger').server;

const ABSENCE_LABELS = ['Intro', 'Recap', 'Credits'];
const EPISODE_ID_PATTERN = /^tt\d{7,10}:\d{1,3}:\d{1,4}$/;

// Canonicalize a client-supplied label to one of the absence
// labels (case-insensitive), or null when the label is not one
// an absence can be asserted for (Preview and Outro are timed
// too irregularly for a blanket "none" claim).
function normalizeLabel(label) {
    if (typeof label !== 'string') return null;
    const hit = ABSENCE_LABELS.find(l => l.toLowerCase() === label.trim().toLowerCase());
    return hit || null;
}

// The provenance class a segment from this identity would carry
// (same derivation as skip-service's intake): identity-shaped
// userIds are provenance classes, never raw identities.
function provenanceOf(userId) {
    if (typeof userId === 'string' && userId.startsWith('dev:')) return 'device';
    if (typeof userId === 'string' && /^[0-9a-f]{32}$/.test(userId)) return 'user';
    return userId;
}

function isDeletedSegment(seg) {
    return !!(seg && seg.deletedAt);
}

// Does a verified, live segment of this label exist for the
// episode (its own doc, or a verified series-wide segment on the
// series doc)? This is the supersede condition, checked at write
// time on submission and approval, and at read time on serving.
async function hasVerifiedSegment(fullId, label) {
    const parsed = parseFullId(fullId);
    const docs = [];
    const own = await skipRepository.findByFullId(fullId);
    if (own) docs.push(own);
    if (parsed.seriesId && parsed.seriesId !== fullId) {
        const series = await skipRepository.findByFullId(parsed.seriesId);
        if (series) docs.push(series);
    }
    return docs.some(doc => (doc.segments || []).some(seg =>
        seg && seg.label === label && seg.verified === true && !isDeletedSegment(seg)
        && (doc.fullId === fullId || seg.seriesSkip === true)));
}

// Submit one assertion. Returns { assertion } on success or
// { conflict: 'duplicate' | 'verified-exists' } when the claim
// cannot be taken. Throws on a malformed episode ID or label so
// the routes can map it to a 400.
async function submitAbsence({ fullId, label, userId }) {
    if (typeof fullId !== 'string' || !EPISODE_ID_PATTERN.test(fullId)) {
        const err = new Error('Absence assertions require an episode ID (tt<id>:<season>:<episode>)');
        err.isValidationError = true;
        throw err;
    }
    const cleanLabel = normalizeLabel(label);
    if (!cleanLabel) {
        const err = new Error('Absence assertions cover Intro, Recap and Credits only');
        err.isValidationError = true;
        throw err;
    }
    const active = await absenceRepository.findActive(fullId, cleanLabel);
    if (active) return { conflict: 'duplicate' };
    if (await hasVerifiedSegment(fullId, cleanLabel)) return { conflict: 'verified-exists' };
    const assertion = await absenceRepository.insert({
        fullId,
        label: cleanLabel,
        status: 'pending',
        submittedBy: userId,
        source: provenanceOf(userId),
        createdAt: new Date()
    });
    log.info({ fullId, label: cleanLabel, submittedBy: userId }, 'Absence assertion submitted for moderation');
    return { assertion };
}

// The pending queue for the admin moderation surface, in the
// same item shape family as pending segments.
async function getPendingAbsences() {
    const docs = await absenceRepository.findPending();
    return docs.map(d => ({
        kind: 'absence',
        absenceId: String(d._id),
        fullId: d.fullId,
        label: d.label,
        source: d.source,
        contributors: [d.submittedBy],
        createdAt: d.createdAt ? new Date(d.createdAt).toISOString() : null
    }));
}

// Moderator resolution from the admin queue: 'approve' publishes
// the flag (or supersedes it on the spot when a verified segment
// has landed since submission), 'delete' rejects it.
async function resolveAbsence(id, action, moderator = 'admin') {
    const doc = await absenceRepository.findById(id);
    if (!doc || doc.status !== 'pending') return null;
    if (action === 'delete') {
        return absenceRepository.updateStatus(id, {
            status: 'rejected', moderatedAt: new Date(), moderatedBy: moderator
        });
    }
    if (action === 'approve') {
        if (await hasVerifiedSegment(doc.fullId, doc.label)) {
            return absenceRepository.updateStatus(id, {
                status: 'superseded', supersededAt: new Date(), supersededBy: 'segment-approved',
                moderatedAt: new Date(), moderatedBy: moderator
            });
        }
        return absenceRepository.updateStatus(id, {
            status: 'approved', moderatedAt: new Date(), moderatedBy: moderator
        });
    }
    return null;
}

// Write-time supersede: a verified segment for (fullId, label)
// retires every live assertion for the pair.
async function supersedeForSegment(fullId, label, by) {
    try {
        if (!ABSENCE_LABELS.includes(label)) return 0;
        const parsed = parseFullId(fullId);
        if (parsed.isEpisode) {
            return await absenceRepository.supersede(fullId, label, by);
        }
        if (parsed.seriesId) {
            return await absenceRepository.supersedeSeries(parsed.seriesId, label, by);
        }
        return 0;
    } catch (e) {
        // Superseding is bookkeeping on top of a segment write
        // that already succeeded; it must never fail that write.
        // The read-time check still keeps flags honest.
        log.warn({ err: e.message, fullId, label }, 'Absence supersede failed; read-time check still applies');
        return 0;
    }
}

// The served flags for one episode: { Intro, Recap, Credits }
// booleans, true only for an approved assertion whose label has
// no verified segment. This is what a client reads to learn
// "confirmed no intro": GET /api/v1/segments/:videoId/absence.
async function getApprovedAbsences(fullId) {
    const absent = { Intro: false, Recap: false, Credits: false };
    if (typeof fullId !== 'string' || !EPISODE_ID_PATTERN.test(fullId)) return absent;
    const docs = await absenceRepository.findApproved(fullId);
    for (const d of docs) {
        if (ABSENCE_LABELS.includes(d.label)) absent[d.label] = true;
    }
    for (const label of ABSENCE_LABELS) {
        if (absent[label] && await hasVerifiedSegment(fullId, label)) {
            absent[label] = false;
        }
    }
    return absent;
}

// Approved absence labels per episode for one show, as a Map of
// fullId -> Set of labels, for the per-episode payload surface.
// The payload builder applies its own verified-label knowledge on
// top, so no per-episode segment reads happen here.
async function getApprovedAbsenceLabelsByEpisode(imdbId) {
    const byEpisode = new Map();
    const docs = await absenceRepository.findApprovedForShow(imdbId);
    for (const d of docs) {
        if (!ABSENCE_LABELS.includes(d.label)) continue;
        if (!byEpisode.has(d.fullId)) byEpisode.set(d.fullId, new Set());
        byEpisode.get(d.fullId).add(d.label);
    }
    return byEpisode;
}

module.exports = {
    ABSENCE_LABELS,
    normalizeLabel,
    provenanceOf,
    submitAbsence,
    getPendingAbsences,
    resolveAbsence,
    supersedeForSegment,
    getApprovedAbsences,
    getApprovedAbsenceLabelsByEpisode,
    hasVerifiedSegment
};
