// Distinct-visitor counting for keyless (anonymous) traffic.
//
// The daily counters count requests, not people. This service keeps,
// per day, a set of visitor hashes so the admin analytics can report
// how many distinct keyless visitors actually showed up. Keyed
// traffic is excluded on purpose: those users are already counted
// exactly through their accounts and API keys.
//
// Privacy shape: a visitor hash is HMAC-SHA256(secret, actor) keyed
// additionally by the period (the HST date for the daily set, the
// HST month for the monthly set). The actor is the addon config
// segment for addon requests, or "ip|user-agent" otherwise. No raw
// IP, user-agent, or config value is ever stored, and because the
// HMAC key rotates with the period, yesterday's hashes cannot be
// linked to today's or reversed without the server secret.
//
// Two sets are kept: dailyVisitors { date, hashes: [] } for DAU and
// monthlyVisitors { month, hashes: [] } for MAU. A monthly set is
// needed because daily-rotated hashes cannot be unioned across days.
// At current traffic the sets are small; if volume ever makes the
// arrays unwieldy, swap the storage for a HyperLogLog — the hashes
// and this module's interface stay the same.
//
// Counting is fire-and-forget, exactly like daily-stats: it never
// slows a request down and a failure never breaks one.

const crypto = require('crypto');
const mongoService = require('./mongodb');
const { classifyRequest, hstDateKey, isKeyedRequest } = require('./daily-stats');

function monthKey(date = new Date()) {
    return hstDateKey(date).slice(0, 7); // YYYY-MM in Pacific/Honolulu
}

function hashSecret() {
    // TOKEN_SECRET is required at boot in production (validateEnv).
    // The fallback only ever applies to tests/dev shells.
    return process.env.TOKEN_SECRET || process.env.CONFIG_ENCRYPTION_KEY || 'introhater-visitor-counts';
}

function visitorHash(actor, period) {
    return crypto
        .createHmac('sha256', `${hashSecret()}:${period}`)
        .update(String(actor))
        .digest('hex')
        .slice(0, 32);
}

// The identity a keyless request is counted under. Mirrors the actor
// choice in live-activity: addon requests are identified by their
// config segment (one per installed user), everything else by
// IP + user-agent.
function actorFor(method, path, req) {
    if (!req) return null;
    if (/^\/[^/]+\/(manifest\.json|stream\/|catalog\/|meta\/)/.test(path)) {
        return 'cfg:' + path.split('/')[1];
    }
    if (req.ip) return `ip:${req.ip}|ua:${(req.headers && req.headers['user-agent']) || ''}`;
    return null;
}

// The daily + monthly hashes for a request, or null when the request
// is not countable keyless traffic (admin/static, or keyed). Pure,
// so the rotation behaviour is unit-testable without a database.
function hashesFor(method, path, req, date = new Date()) {
    if (!classifyRequest(method, path).length) return null;
    if (isKeyedRequest(req)) return null;
    const actor = actorFor(method, path, req);
    if (!actor) return null;
    return {
        daily: visitorHash(actor, hstDateKey(date)),
        monthly: visitorHash(actor, monthKey(date))
    };
}

const collections = {};
async function getCollection(name) {
    if (!collections[name]) collections[name] = await mongoService.getCollection(name);
    return collections[name];
}

function record(method, path, req, date = new Date()) {
    let hashes;
    try {
        hashes = hashesFor(method, path, req, date);
    } catch {
        return;
    }
    if (!hashes) return;
    getCollection('dailyVisitors')
        .then(col => (col ? col.updateOne(
            { date: hstDateKey(date) },
            { $addToSet: { hashes: hashes.daily } },
            { upsert: true }
        ) : null))
        .catch(() => {});
    getCollection('monthlyVisitors')
        .then(col => (col ? col.updateOne(
            { month: monthKey(date) },
            { $addToSet: { hashes: hashes.monthly } },
            { upsert: true }
        ) : null))
        .catch(() => {});
}

// Map of HST date -> distinct keyless visitor count, for the last
// `days` daily documents.
async function getDailyVisitorCounts(days = 30) {
    const col = await getCollection('dailyVisitors');
    if (!col) return {};
    const docs = await col.find({}).sort({ date: -1 }).limit(days).toArray();
    const out = {};
    for (const d of docs) out[d.date] = (d.hashes || []).length;
    return out;
}

// Distinct keyless visitors in one HST month ('YYYY-MM').
async function getMonthlyVisitorCount(month = monthKey()) {
    const col = await getCollection('monthlyVisitors');
    if (!col) return 0;
    const doc = await col.findOne({ month });
    return doc ? (doc.hashes || []).length : 0;
}

module.exports = {
    monthKey,
    visitorHash,
    actorFor,
    hashesFor,
    record,
    getDailyVisitorCounts,
    getMonthlyVisitorCount
};
