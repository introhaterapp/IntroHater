// Install-token analytics (Analytics Addition 3, Dec 22 2026).
//
// Additions 1+2 of the analytics plan count requests and daily
// visitors, but neither can answer "how many installs exist, and
// how many are still active?" — an IP hash rotates daily and a
// manifest fetch is not an install. So each first-party client
// carries a random anonymous install token:
//
//   - the Stremio configure page embeds a fresh one in the manifest
//     URL it generates (?it=<token>);
//   - the browser extension generates one on first run, persists it
//     in extension storage, and includes it in its play/skip events;
//   - the Jellyfin plugin generates one, persists it in its config,
//     and includes it in its playback-report events;
//   - the Emby plugin generates one the same way and sends it as a
//     header on its segment lookups.
//
// A token is 128 bits of randomness rendered as 32 lowercase hex
// chars. It is NOT an account, NOT a credential, and is never
// derived from an IP, a user-agent, or any other request property.
// The server records exactly three things per token in the
// `installs` collection: the token, the client family, and the
// first/last time it was seen. Nothing else is stored.
//
// Writes are fire-and-forget and throttled to at most one per token
// per hour (in-memory; a restart may allow one extra write), so a
// busy client can never turn this into a write amplifier. A failed
// write is dropped silently — analytics must never break a request.
//
// The whole feature sits behind INSTALL_TOKENS=true (the Phase 0
// flag pattern): with the flag off, captures are no-ops, the
// configure page still emits its (harmless) token parameter, and
// the admin payload reports zeros.

const crypto = require('crypto');
const mongoService = require('./mongodb');
const eventsService = require('./events');
const log = require('../utils/logger').child({ component: '[Installs]' });

const TOKEN_PATTERN = /^[0-9a-f]{32}$/;
const TOUCH_THROTTLE_MS = 60 * 60 * 1000;
const MAX_THROTTLE_ENTRIES = 10000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function isEnabled(env = process.env) {
    return env.INSTALL_TOKENS === 'true';
}

function isValidToken(token) {
    return typeof token === 'string' && TOKEN_PATTERN.test(token);
}

function generateToken() {
    return crypto.randomBytes(16).toString('hex');
}

// token -> epoch ms of the last write this process performed.
const lastTouch = new Map();

let collectionPromise = null;
async function getInstallsCollection() {
    if (!collectionPromise) {
        collectionPromise = (async () => {
            const col = await mongoService.getCollection('installs');
            if (!col) { collectionPromise = null; return null; }
            try {
                await col.createIndex({ token: 1 }, { unique: true });
                await col.createIndex({ lastSeen: -1 });
                await col.createIndex({ client: 1 });
            } catch {
                // Index creation is best-effort; writes must not depend on it.
            }
            return col;
        })();
    }
    return collectionPromise;
}

// Record one sighting of a token. Returns true when a write was
// scheduled (flag on, token valid, outside the throttle window).
// The client is whitelisted against the events service's client
// families; anything else lands as 'unknown'.
function touch(token, client) {
    try {
        if (!isEnabled() || !isValidToken(token)) return false;
        const cleanClient = eventsService.CLIENT_TYPES.includes(client) ? client : 'unknown';
        const now = Date.now();
        const last = lastTouch.get(token);
        if (last !== undefined && now - last < TOUCH_THROTTLE_MS) return false;
        if (lastTouch.size >= MAX_THROTTLE_ENTRIES) {
            // Bound the map: drop the oldest entries first.
            const cutoff = now - TOUCH_THROTTLE_MS;
            for (const [key, at] of lastTouch) {
                if (at <= cutoff) lastTouch.delete(key);
            }
            if (lastTouch.size >= MAX_THROTTLE_ENTRIES) lastTouch.clear();
        }
        lastTouch.set(token, now);
        (async () => {
            try {
                const col = await getInstallsCollection();
                if (!col) return;
                const ts = new Date(now);
                await col.updateOne(
                    { token },
                    {
                        $setOnInsert: { token, client: cleanClient, firstSeen: ts },
                        $set: { lastSeen: ts }
                    },
                    { upsert: true }
                );
            } catch (err) {
                log.debug({ err: err && err.message }, 'Install touch write failed; dropping');
            }
        })();
        return true;
    } catch {
        return false;
    }
}

// Pull a token off a live request: the ?it= query parameter (the
// Stremio manifest URL the configure page generates, and anything
// derived from it) or the X-IH-Install-Token header (the plugins'
// API calls). The client family is the events service's own
// derivation for the same request, so an install is attributed
// exactly the way that client's events are.
function captureFromRequest(req) {
    try {
        if (!isEnabled() || !req) return;
        let token = null;
        if (req.query && typeof req.query.it === 'string') token = req.query.it;
        else if (req.headers && typeof req.headers['x-ih-install-token'] === 'string') token = req.headers['x-ih-install-token'];
        if (!isValidToken(token)) return;
        touch(token, eventsService.clientFor(req, req.path));
    } catch {
        // Never throw into a request path.
    }
}

// The admin-analytics read: total installs and installs seen in
// the last 7 days, overall and per client family.
async function getInstallStats() {
    const empty = { total: 0, weeklyActive: 0, byClient: [] };
    if (!isEnabled()) return empty;
    const col = await getInstallsCollection();
    if (!col) return empty;
    const weekAgo = new Date(Date.now() - WEEK_MS);
    const [total, weeklyActive, rows] = await Promise.all([
        col.countDocuments({}),
        col.countDocuments({ lastSeen: { $gte: weekAgo } }),
        col.aggregate([
            {
                $group: {
                    _id: '$client',
                    installs: { $sum: 1 },
                    weeklyActive: { $sum: { $cond: [{ $gte: ['$lastSeen', weekAgo] }, 1, 0] } }
                }
            },
            { $sort: { installs: -1 } }
        ]).toArray()
    ]);
    return {
        total,
        weeklyActive,
        byClient: rows.map(r => ({
            client: r._id || 'unknown',
            installs: r.installs || 0,
            weeklyActive: r.weeklyActive || 0
        }))
    };
}

module.exports = {
    TOKEN_PATTERN,
    TOUCH_THROTTLE_MS,
    isEnabled,
    isValidToken,
    generateToken,
    touch,
    captureFromRequest,
    getInstallStats,
    _resetThrottle: () => lastTouch.clear(),
    _lastTouch: lastTouch
};
