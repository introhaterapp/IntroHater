// Daily usage counters for the admin analytics dashboard.
//
// One document per day (Pacific/Honolulu) in the `dailyStats`
// collection: { date, pageViews, apiRequests, addonRequests,
// segmentServes }. Counting is fire-and-forget on the response
// 'finish' event, so it never slows a request down, and a counting
// failure never breaks one.
//
// apiRequests and addonRequests also carry a keyed/keyless split
// (apiRequestsKeyed / apiRequestsKeyless, addonRequestsKeyed /
// addonRequestsKeyless). "Keyed" means a real per-user API key was
// validated for the request; the built-in public client key and the
// synthetic anonymous-read identity do NOT count as keyed. The split
// lives only in these counters — anonymous traffic is never written
// to the per-request apiUsage log, whose rows other services
// (harvest-guard, the key deep-dive) assume are real keys.

const mongoService = require('./mongodb');

function hstDateKey(date = new Date()) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Pacific/Honolulu',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(date);
}

// Decide which counters a request increments. Admin traffic and
// static assets are not counted; the point is real usage.
function classifyRequest(method, path) {
    const counters = [];
    if (!method || !path) return counters;
    if (path.startsWith('/api/admin') || path.startsWith('/api-docs')) return counters;

    if (path.startsWith('/api/')) {
        counters.push('apiRequests');
        if (method === 'GET' && path.startsWith('/api/segments/')) counters.push('segmentServes');
        return counters;
    }

    // Stremio addon routes carry a config/token segment:
    // /<config>/manifest.json, /<config>/stream/..., etc. The bare
    // /manifest.json is the website's PWA manifest, not the addon.
    if (/^\/[^/]+\/(manifest\.json|stream\/|catalog\/|meta\/)/.test(path)) {
        counters.push('addonRequests');
        if (path.includes('/stream/')) counters.push('segmentServes');
        return counters;
    }

    if (method === 'GET' && (!/\.[a-z0-9]+$/i.test(path) || /\.html$/i.test(path))) {
        counters.push('pageViews');
    }
    return counters;
}

// True only when the request was authenticated with a real per-user
// API key (src/middleware/apiAuth.js sets req.apiKey). The built-in
// public client key gets an _id of 'public_key_<name>' and the
// keyless public-read path gets a synthetic identity flagged
// isPublicAnonymous with a null _id — both are anonymous traffic.
function isKeyedRequest(req) {
    const key = req && req.apiKey;
    if (!key || !key._id || key.isPublicAnonymous) return false;
    if (String(key._id).startsWith('public_key_')) return false;
    return true;
}

// Build the $inc document for a classified request, including the
// keyed/keyless split for the api/addon counters. Pure, so the split
// is unit-testable without a database.
function buildIncrements(counters, keyed) {
    const inc = {};
    for (const name of counters) {
        inc[name] = 1;
        if (name === 'apiRequests' || name === 'addonRequests') {
            inc[name + (keyed ? 'Keyed' : 'Keyless')] = 1;
        }
    }
    return inc;
}

let collection = null;
async function getCollection() {
    if (!collection) collection = await mongoService.getCollection('dailyStats');
    return collection;
}

function recordRequest(method, path, keyed = false) {
    const counters = classifyRequest(method, path);
    if (!counters.length) return;
    const inc = buildIncrements(counters, keyed);
    getCollection()
        .then(col => (col ? col.updateOne({ date: hstDateKey() }, { $inc: inc }, { upsert: true }) : null))
        .catch(() => {});
}

async function getDailyStats(days = 30) {
    const col = await getCollection();
    if (!col) return [];
    return col.find({}).sort({ date: -1 }).limit(days).toArray();
}

module.exports = { hstDateKey, classifyRequest, recordRequest, getDailyStats, isKeyedRequest, buildIncrements };
