// Shared input validation for the segment, submission and moderation
// routes. Before this module existed, the checks lived only on the
// device-identity submit route in v1.js; the keyed submit, the web
// submission endpoints and the admin moderation endpoints each checked
// little or nothing, so malformed bodies (NaN times, object IDs,
// unbounded ends) reached the services and the database. These helpers
// are the single definition the routes now share.

// Full video ID: an IMDb ID, optionally with :season:episode.
// Same pattern the device submit route has always enforced.
const VIDEO_ID_PATTERN = /^tt\d{7,10}(:\d{1,3}:\d{1,4})?$/;

// Bare IMDb ID (series or movie level, no episode suffix).
const IMDB_ID_PATTERN = /^tt\d{7,10}$/;

function isValidVideoId(id) {
    return typeof id === 'string' && VIDEO_ID_PATTERN.test(id);
}

function isValidImdbId(id) {
    return typeof id === 'string' && IMDB_ID_PATTERN.test(id);
}

// Read routes accept more than IMDb IDs (the v1 read swagger documents
// Kitsu IDs too), so reads get a shape check instead of the IMDb
// pattern: a bounded string of ID characters. It exists to keep
// objects, arrays and path junk out of the service layer, not to
// police which ID namespaces exist.
const READ_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,63}$/;

function isValidReadId(id) {
    return typeof id === 'string' && READ_ID_PATTERN.test(id);
}

// Segment times in seconds. The 86400 cap (24h) matches the device
// submit route; no real video is longer, and an unbounded end is how
// junk segments get stored.
const MAX_SEGMENT_END = 86400;

function isValidSegmentTimes(start, end) {
    return typeof start === 'number' && typeof end === 'number'
        && Number.isFinite(start) && Number.isFinite(end)
        && start >= 0 && end > start && end <= MAX_SEGMENT_END;
}

// Integer within an inclusive range (season, episode, segment index).
function isIntInRange(value, min, max) {
    return Number.isInteger(value) && value >= min && value <= max;
}

const SEGMENT_LABELS = ['Intro', 'Recap', 'Credits', 'Preview', 'Outro'];

// Free-form label fields (the web /submit flow) get a type and length
// check only; the whitelist mapping lives on the device route, whose
// clients are known. Returns null when the label is unusable.
function cleanLabelText(label) {
    if (typeof label !== 'string') return null;
    const trimmed = label.trim();
    if (!trimmed || trimmed.length > 32) return null;
    return trimmed;
}

// Canonical fullId parser (Loop 7). ID families:
//   tt0903747:1:2          IMDb:  series = tt0903747, season/episode follow
//   kitsu:12345:7          Kitsu: series = kitsu:12345, season implied 1,
//                          the last part is the EPISODE number
//   mal:/anidb:/tvdb:<id>:<s>:<e>  prefixed, series = first two parts
// A bare series ID returns isEpisode: false with seriesId = the ID
// itself. The naive split(':')[0] parse used across the codebase
// silently produced seriesId 'kitsu' / 'mal' and wrong season/episode
// for every prefixed family (audit F14/F16).
function parseFullId(fullId) {
    const id = String(fullId || '');
    const parts = id.split(':');
    if (id.startsWith('kitsu:')) {
        if (parts.length >= 3) {
            return { seriesId: parts.slice(0, 2).join(':'), season: 1, episode: parseInt(parts[2], 10) || null, isEpisode: true };
        }
        return { seriesId: id, season: null, episode: null, isEpisode: false };
    }
    if (/^(mal|anidb|tvdb):/.test(id)) {
        if (parts.length >= 4) {
            return { seriesId: parts.slice(0, 2).join(':'), season: parseInt(parts[2], 10) || null, episode: parseInt(parts[3], 10) || null, isEpisode: true };
        }
        return { seriesId: parts.slice(0, 2).join(':'), season: null, episode: null, isEpisode: false };
    }
    if (parts.length >= 3) {
        return { seriesId: parts[0], season: parseInt(parts[1], 10) || null, episode: parseInt(parts[2], 10) || null, isEpisode: true };
    }
    return { seriesId: parts[0], season: null, episode: null, isEpisode: false };
}

module.exports = {
    VIDEO_ID_PATTERN,
    IMDB_ID_PATTERN,
    READ_ID_PATTERN,
    MAX_SEGMENT_END,
    SEGMENT_LABELS,
    isValidVideoId,
    isValidImdbId,
    isValidReadId,
    isValidSegmentTimes,
    isIntInRange,
    cleanLabelText,
    parseFullId,
};
