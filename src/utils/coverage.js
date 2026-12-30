// The ONE coverage derivation (arm116, audit round 2 item D2).
//
// Before arm116 every surface counted a show its own way and the
// numbers disagreed in public: the show page counted the catalog
// doc's episode entries, search unioned the catalog keys with a
// live scan of the segment store (picking up episodes the catalog
// never baked, plus outright garbage keys like a season numbered
// 46474), and the catalog doc's `totalSegments` field actually
// held an EPISODE count that the catalog table and the show page
// then displayed as "segments" / "skip times".
//
// This module is the single derivation all of those surfaces now
// share. It is pure (no I/O): callers feed it the two baked stores
// that describe a show, the catalog doc's episode map and the
// segment summary (or a live fold shaped like one), and every
// surface reads the same four numbers off the result:
//
//   episodesTracked    distinct plausible episode keys tracked
//                      for the show (catalog ∪ summary)
//   episodesWithTimings  tracked episodes carrying at least one
//                      serving timing (a verified segment's pick)
//   seasonsCovered     distinct plausible seasons in the tracked set
//   totalSegments      baked segment timings across the tracked
//                      episodes (the sum of the catalog's baked
//                      per-episode counts)
//
// The plausibility gate is the other half of the fix (audit D1):
// the stores hold episode keys no numbering system could produce
// (season 46474, episode NaN, episode 0, text in the season slot).
// Those keys are quarantined here, at bake time in the writers,
// and in the summary fold, so they can never be counted or
// rendered as a season again. The segment store itself is NOT
// gated: a document stored under a nonsense ID still serves to a
// client that literally asks for that ID, exactly as before. Only
// the baked and counted surfaces refuse to treat it as an episode
// of the show.
//
// The bounds are generous on purpose. The largest real season
// number in the store today is 89 and the largest real episode
// number is 2,526 (long anime keyed by absolute episode number);
// the caps sit far above both and far below the garbage.

const MAX_PLAUSIBLE_SEASON = 99;
const MAX_PLAUSIBLE_EPISODE = 9999;

function isPlausibleEpisode(season, episode) {
    return Number.isInteger(season) && season >= 0 && season <= MAX_PLAUSIBLE_SEASON
        && Number.isInteger(episode) && episode >= 1 && episode <= MAX_PLAUSIBLE_EPISODE;
}

// "s:e" -> { season, episode } when the key is a plausible
// episode key, else null. Non-numeric parts (NaN, text seasons,
// missing halves) all answer null.
function parseEpisodeKey(key) {
    if (typeof key !== 'string') return null;
    const parts = key.split(':');
    if (parts.length !== 2) return null;
    if (!/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) return null;
    const season = parseInt(parts[0], 10);
    const episode = parseInt(parts[1], 10);
    return isPlausibleEpisode(season, episode) ? { season, episode } : null;
}

// Baked segment timings across a catalog episode map: the sum of
// the per-episode baked counts over plausible keys. This is what
// the catalog doc's totalSegments field now stores (the bake
// derives it here), what the show page calls "skip times", and
// what the catalog table sorts as "Most segments".
function catalogSegmentTotal(episodes) {
    let total = 0;
    for (const [key, entry] of Object.entries(episodes || {})) {
        if (!entry || !parseEpisodeKey(key)) continue;
        if (typeof entry.count === 'number' && Number.isFinite(entry.count)) total += entry.count;
        else if (Array.isArray(entry.segments)) total += entry.segments.length;
    }
    return total;
}

// The shared derivation. `catalogEpisodes` is the catalog doc's
// episode map (or null); `summary` is the show's segment summary
// doc, a live fold shaped like one, or null. Either input may be
// missing; the union treats whichever exists as evidence.
function computeCoverage(catalogEpisodes, summary) {
    const tracked = new Set();
    const seasons = new Set();
    for (const key of Object.keys(catalogEpisodes || {})) {
        const parsed = parseEpisodeKey(key);
        if (parsed) {
            tracked.add(key);
            seasons.add(parsed.season);
        }
    }
    const summaryEpisodes = (summary && summary.episodes) || {};
    for (const key of Object.keys(summaryEpisodes)) {
        const parsed = parseEpisodeKey(key);
        if (parsed) {
            tracked.add(key);
            seasons.add(parsed.season);
        }
    }
    let episodesWithTimings = 0;
    for (const key of tracked) {
        const labels = summaryEpisodes[key];
        if (!labels) continue;
        for (const entry of Object.values(labels)) {
            if (entry && entry.serving && typeof entry.serving.start === 'number' && typeof entry.serving.end === 'number') {
                episodesWithTimings++;
                break;
            }
        }
    }
    let episodesTracked = tracked.size;
    // A movie (or a series-level skip) lives on the bare show doc
    // with no episode keys at all; the historical coverage count
    // for it is one tracked, one covered item. Preserved so movie
    // search results keep the numbers they have always shown.
    if (episodesTracked === 0 && summary && summary.hasSeriesSkip) {
        episodesTracked = 1;
        episodesWithTimings = 1;
    }
    return {
        episodesTracked,
        episodesWithTimings,
        seasonsCovered: seasons.size,
        totalSegments: catalogSegmentTotal(catalogEpisodes)
    };
}

module.exports = {
    MAX_PLAUSIBLE_SEASON,
    MAX_PLAUSIBLE_EPISODE,
    isPlausibleEpisode,
    parseEpisodeKey,
    catalogSegmentTotal,
    computeCoverage
};
