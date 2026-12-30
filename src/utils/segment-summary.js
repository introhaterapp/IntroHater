// Pure folds behind the per-show segment summary (see
// src/services/skip-service.js, buildShowSegmentSummary). The
// episodes route folds every visible segment row of a show into
// per-episode label statuses plus the serving timing per label;
// these functions compute that fold from the live rows, from a
// stored summary, and from one episode's raw stored segments, so
// the three sources can never drift apart. No I/O anywhere in
// this module.

const { parseEpisodeKey } = require('./coverage');

// The per-label fold for one episode's visible rows: whether a
// verified segment exists, whether any segment came from the
// community, and the serving timing (verified only, most votes
// wins, first wins ties — the pick the episodes route and
// getCurrentSegment have always made).
function foldEpisodeLabels(items) {
    const labels = new Map();
    for (const s of items || []) {
        if (!s) continue;
        const label = s.label || 'Intro';
        const cur = labels.get(label) || { verified: false, community: false, any: false, serving: null };
        cur.any = true;
        if (s.verified) cur.verified = true;
        if (s.source === 'user' || s.source === 'device' || s.source === 'community' || s.source == null) cur.community = true;
        if (s.verified && typeof s.start === 'number' && typeof s.end === 'number') {
            const votes = s.votes || 0;
            if (!cur.serving || votes > cur.serving.votes) {
                cur.serving = { start: s.start, end: s.end, votes };
            }
        }
        labels.set(label, cur);
    }
    return labels;
}

// Rows (skipRepository.getShowSegmentRows shape) -> the two
// maps the episodes route builds its payload from: label
// statuses keyed by videoId, and serving timings keyed by
// videoId.
function foldShowSegmentRows(rows) {
    const grouped = new Map();
    for (const s of rows || []) {
        if (!s || !s.videoId) continue;
        if (!grouped.has(s.videoId)) grouped.set(s.videoId, []);
        grouped.get(s.videoId).push(s);
    }
    const byEpisode = new Map();
    const servingByEpisode = new Map();
    for (const [videoId, items] of grouped) {
        const status = new Map();
        const serving = new Map();
        for (const [label, e] of foldEpisodeLabels(items)) {
            status.set(label, { verified: e.verified, community: e.community, any: e.any });
            if (e.serving) serving.set(label, e.serving);
        }
        if (status.size) byEpisode.set(videoId, status);
        if (serving.size) servingByEpisode.set(videoId, serving);
    }
    return { byEpisode, servingByEpisode };
}

// Stored summary -> the same two maps, so the episodes route
// cannot tell which source fed it. Implausible episode keys
// (arm116: a season numbered 46474, an episode numbered NaN or
// 0) are refused here as well as at build time, so a summary
// baked before the gate existed still cannot put a nonsense
// season in front of the route.
function mapsFromSegmentSummary(imdbId, summary) {
    const byEpisode = new Map();
    const servingByEpisode = new Map();
    for (const [epKey, labels] of Object.entries((summary && summary.episodes) || {})) {
        if (!parseEpisodeKey(epKey)) continue;
        const status = new Map();
        const serving = new Map();
        for (const [label, e] of Object.entries(labels || {})) {
            if (!e) continue;
            status.set(label, { verified: !!e.verified, community: !!e.community, any: true });
            if (e.serving && typeof e.serving.start === 'number' && typeof e.serving.end === 'number') {
                serving.set(label, { start: e.serving.start, end: e.serving.end, votes: e.serving.votes || 0 });
            }
        }
        if (status.size) byEpisode.set(`${imdbId}:${epKey}`, status);
        if (serving.size) servingByEpisode.set(`${imdbId}:${epKey}`, serving);
    }
    return { byEpisode, servingByEpisode };
}

// The visibility half of getShowSegmentRows' aggregation $match,
// applied to a raw stored segment: soft-deleted segments (the
// field exists at all, even as a tombstone value) and held or
// quarantined segments are invisible. The summary's per-episode
// refresh folds raw docs, so it must reach the same visible set
// the aggregation would have returned.
function isSummaryVisibleSegment(seg) {
    if (!seg) return false;
    if ('deletedAt' in seg) return false;
    if (seg.held === true) return false;
    if (seg.heldSeries === true) return false;
    if (seg.quarantined === true) return false;
    return true;
}

// One episode's raw segments -> its stored summary entry
// ({ label: { verified, community, serving? } }).
function summarizeEpisodeSegments(segments) {
    const items = [];
    for (const seg of segments || []) {
        if (!isSummaryVisibleSegment(seg)) continue;
        items.push({
            label: seg.label || 'Intro',
            verified: !!seg.verified,
            source: seg.source === undefined ? null : seg.source,
            start: seg.start,
            end: seg.end,
            votes: seg.votes || 0
        });
    }
    const entry = {};
    for (const [label, e] of foldEpisodeLabels(items)) {
        const stored = { verified: e.verified, community: e.community };
        if (e.serving) stored.serving = e.serving;
        entry[label] = stored;
    }
    return entry;
}

// Series-wide skips live on the bare show doc and are served
// into every episode read with no visibility filter (see
// getSegmentsUncached in skip-service), so the flag mirrors
// that exactly: any stored segment flagged seriesSkip, visible
// or not.
function docHasSeriesSkip(doc) {
    return !!((doc && doc.segments) || []).some(s => s && s.seriesSkip);
}

// The fold maps (keyed by videoId) -> the stored summary's
// episodes shape ({ "s:e": { label: { verified, community,
// serving? } } }), for one IMDb show. The bare show doc is not
// an episode and is skipped, and so is any videoId whose raw
// season/episode parts do not form a plausible episode key
// (arm116): the summary is a baked surface, and nonsense
// numbering is quarantined out of it. The epKey comes from the
// raw fullId parts, not parseFullId: parseFullId maps season 0
// (specials) to null, which would key those episodes "null:1"
// and the routes, keying lookups by the catalog's numeric
// season, would never find them.
function summaryEpisodesFromFold(imdbId, byEpisode, servingByEpisode) {
    const episodes = {};
    for (const [videoId, status] of byEpisode || []) {
        if (videoId === imdbId) continue;
        const parts = String(videoId).split(':');
        if (parts.length < 3 || parts[0] !== imdbId) continue;
        const epKey = `${parts[1]}:${parts[2]}`;
        if (!parseEpisodeKey(epKey)) continue;
        const serving = (servingByEpisode && servingByEpisode.get(videoId)) || new Map();
        const entry = {};
        for (const [label, e] of status) {
            const stored = { verified: e.verified, community: e.community };
            const sv = serving.get(label);
            if (sv) stored.serving = sv;
            entry[label] = stored;
        }
        episodes[epKey] = entry;
    }
    return episodes;
}

module.exports = {
    foldEpisodeLabels,
    foldShowSegmentRows,
    mapsFromSegmentSummary,
    isSummaryVisibleSegment,
    summarizeEpisodeSegments,
    docHasSeriesSkip,
    summaryEpisodesFromFold
};
