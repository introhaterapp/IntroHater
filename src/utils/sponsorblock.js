// SponsorBlock wire-format translation for IntroHater segments.
//
// IntroHater stores segments as { start, end, label, votes, verified, ... }
// with start/end in seconds and a free-form-ish label ('Intro', 'Outro',
// 'Recap', 'Credits', 'Preview', 'OP', ...). SponsorBlock clients expect
// { segment: [start, end], category, UUID, actionType, locked, votes }.
// This module is the ONLY place that knows both shapes; the route handler
// in src/routes/v1.js reuses skipService.getSegments() for the lookup and
// translates with the helpers here. No query logic lives in this file.

// Stored segments carry no id, so UUIDs are derived deterministically
// (UUID v5) from the segment's identity: videoId + mapped category +
// start + end. Same stored segment => same UUID on every request, which
// is what SponsorBlock clients rely on for vote/dedup bookkeeping.
// Namespace: uuid v5 of 'introhater-sponsorblock' under the DNS namespace,
// generated once and frozen here.
const { v5: uuidv5 } = require('uuid');
const SPONSORBLOCK_NAMESPACE = '8b9b0c7a-0b9c-599e-ab01-8409cee684bc';

// Internal label -> SponsorBlock category.
//
// SponsorBlock's category definitions (sponsor.ajay.app / wiki):
//   intro   — "Intro" / opening sequence
//   outro   — "Outro" / end credits
//   preview — "Recap/preview": a recap of previous episodes OR a preview
//             of upcoming content
// That makes the mapping:
//   Intro, OP (anime opening)            -> intro
//   Outro, Credits, ED (anime ending)   -> outro  (SponsorBlock files end
//                                                  credits under 'outro')
//   Recap, Preview                       -> preview (NOT intro: a recap is
//                                                  not skippable opening
//                                                  content, and SponsorBlock
//                                                  has a dedicated bucket)
// Any other label has no SponsorBlock equivalent and is OMITTED from the
// SponsorBlock response (it is still served by the native v1 endpoints).
const LABEL_TO_CATEGORY = {
    intro: 'intro',
    op: 'intro',
    outro: 'outro',
    credits: 'outro',
    ed: 'outro',
    recap: 'preview',
    preview: 'preview'
};

// All SponsorBlock categories this server can emit.
const KNOWN_CATEGORIES = [...new Set(Object.values(LABEL_TO_CATEGORY))];

function categoryForLabel(label) {
    if (!label) return 'intro'; // stored default label is 'Intro'
    return LABEL_TO_CATEGORY[String(label).trim().toLowerCase()] || null;
}

function segmentUuid(videoId, category, start, end) {
    return uuidv5(`${videoId}|${category}|${start}|${end}`, SPONSORBLOCK_NAMESPACE);
}

// Translate one stored segment to the SponsorBlock shape, or return null
// when the segment's label has no SponsorBlock category.
function toSponsorBlockSegment(seg, videoId) {
    const category = categoryForLabel(seg.label);
    if (!category) return null;
    const out = {
        segment: [seg.start, seg.end],
        UUID: segmentUuid(videoId, category, seg.start, seg.end),
        category,
        actionType: 'skip',
        // SponsorBlock 'locked' = moderator-locked against edits; the
        // closest IntroHater signal is community verification.
        locked: seg.verified ? 1 : 0,
        votes: seg.votes || 0
        // Deliberately omitted, matching the native export's privacy and
        // data limits: no userID (contributor identities are not exposed)
        // and no videoDuration (IntroHater does not store episode runtime).
    };
    // Serve info (arm107): when the read path attached confidence
    // and submissionCount (the public read routes ask it to), they
    // ride along as extra fields. SponsorBlock clients ignore keys
    // they do not know; segments without the fields (internal
    // callers) translate exactly as before.
    if (typeof seg.confidence === 'number') out.confidence = seg.confidence;
    if (typeof seg.submissionCount === 'number') out.submissionCount = seg.submissionCount;
    return out;
}

// Parse SponsorBlock's category selection params.
//   categories=["intro","outro"]  (JSON array, the canonical form)
//   category=intro                (single-category convenience form)
// Returns a Set of requested category names, or null for "all categories"
// (SponsorBlock's behaviour when neither param is given). Unknown category
// names are kept in the set — they simply match nothing.
function parseRequestedCategories(query) {
    const requested = new Set();
    if (query.categories) {
        try {
            const parsed = JSON.parse(query.categories);
            if (Array.isArray(parsed)) parsed.forEach(c => requested.add(String(c)));
            else requested.add(String(parsed));
        } catch {
            // Tolerate a bare (non-JSON) value as a single category.
            requested.add(String(query.categories));
        }
    }
    if (query.category) requested.add(String(query.category));
    return requested.size > 0 ? requested : null;
}

// Parse SponsorBlock's actionTypes param (JSON array). Returns a Set or
// null when absent/unparseable. IntroHater segments are all actionType
// 'skip', so a request that does not include 'skip' matches nothing.
function parseActionTypes(query) {
    if (!query.actionTypes) return null;
    try {
        const parsed = JSON.parse(query.actionTypes);
        if (Array.isArray(parsed)) return new Set(parsed.map(String));
    } catch { /* fall through */ }
    return null;
}

// Full translation for one video: filter + map + sort by start time
// (SponsorBlock clients expect chronological order).
function toSponsorBlockResponse(segments, videoId, query = {}) {
    const requested = parseRequestedCategories(query);
    const actionTypes = parseActionTypes(query);
    if (actionTypes && !actionTypes.has('skip')) return [];
    return (segments || [])
        .map(seg => toSponsorBlockSegment(seg, videoId))
        .filter(Boolean)
        .filter(s => !requested || requested.has(s.category))
        .sort((a, b) => a.segment[0] - b.segment[0]);
}

module.exports = {
    SPONSORBLOCK_NAMESPACE,
    LABEL_TO_CATEGORY,
    KNOWN_CATEGORIES,
    categoryForLabel,
    segmentUuid,
    toSponsorBlockSegment,
    parseRequestedCategories,
    toSponsorBlockResponse
};
