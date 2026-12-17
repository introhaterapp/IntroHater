// In-memory live activity tracker for the admin analytics
// dashboard's "live now" panel. Keeps the last 30 minutes of
// classified requests (same classifier as the daily counters) with a
// hashed actor id, so the dashboard can show how many distinct
// addon users / API clients / visitors are active right now.
// Nothing here is persisted and no raw identifier is stored: actors
// are truncated SHA-256 hashes of the addon config segment, the API
// key id, or the client IP.

const crypto = require('crypto');
const { classifyRequest } = require('./daily-stats');

const WINDOW_MS = 30 * 60 * 1000;
const MAX_EVENTS = 20000;

let events = []; // { t, kinds: [...], actor }

function hashActor(value) {
    if (!value) return null;
    return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
}

function actorFor(method, path, req) {
    // Addon requests carry the user's config as the first segment.
    if (/^\/[^/]+\/(manifest\.json|stream\/|catalog\/|meta\/)/.test(path)) {
        return hashActor(path.split('/')[1]);
    }
    if (path.startsWith('/api/') && req && req.apiKey && req.apiKey._id) {
        return hashActor('key:' + req.apiKey._id);
    }
    if (req && req.ip) return hashActor('ip:' + req.ip);
    return null;
}

function record(method, path, req, now = Date.now()) {
    const kinds = classifyRequest(method, path);
    if (!kinds.length) return;
    events.push({ t: now, kinds, actor: actorFor(method, path, req) });
    if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
}

function snapshot(now = Date.now()) {
    const cutoff = now - WINDOW_MS;
    events = events.filter(e => e.t >= cutoff);
    const within = (e, ms) => e.t >= now - ms;
    const count = (ms, kind) =>
        events.filter(e => within(e, ms) && (!kind || e.kinds.includes(kind))).length;
    const distinct = (ms, kind) =>
        new Set(events.filter(e => within(e, ms) && e.kinds.includes(kind) && e.actor).map(e => e.actor)).size;

    let wsConnections = 0;
    try {
        wsConnections = require('./ws-ticker').getConnectionCount() || 0;
    } catch (e) {
        // Ticker not started (e.g. tests); report zero.
    }

    return {
        generatedAt: new Date(now).toISOString(),
        requests5m: count(5 * 60 * 1000),
        requests15m: count(15 * 60 * 1000),
        segmentServes5m: count(5 * 60 * 1000, 'segmentServes'),
        activeAddonUsers15m: distinct(15 * 60 * 1000, 'addonRequests'),
        activeApiClients15m: distinct(15 * 60 * 1000, 'apiRequests'),
        activeVisitors15m: distinct(15 * 60 * 1000, 'pageViews'),
        wsConnections
    };
}

module.exports = { record, snapshot, hashActor, actorFor };
