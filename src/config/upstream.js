// Upstream service configuration lives in a private module that is
// not part of this repository (src/config/private/upstream.impl.js).
// When it is absent, every upstream-backed feature degrades to off:
// lookups return nothing, extra imports stay disabled, source
// taxonomies fall back to the community-only lists below, and the
// generous stats use local data only.
const path = require('path');
const fs = require('fs');

let impl = null;
const implPath = path.join(__dirname, 'private', 'upstream.impl.js');
if (fs.existsSync(implPath)) {
    try { impl = require(implPath); } catch (e) { impl = null; }
}

const INERT = {
    ANIME_TS: { CLIENT_ID: null, BASE_URL: null },
    INTRO_LOOKUP: { BASE_URL: null },
    MEDIA_LOOKUP: { BASE_URL: null, API_KEY: null },
    DUMP_IMPORT: { ENABLED: false },
    SOURCE_TAXONOMY: ['community', 'device', 'api'],
    AUTOMATED_SOURCES: [],
    TRUSTED_SOURCES: [],
    PERMISSION_GATED: [],
    PARTNER_VIEWS: {},
    TRACKING: null,
    EXTRA_HEALTH_CHECKS: []
};

module.exports = impl ? Object.assign({}, INERT, impl) : INERT;
