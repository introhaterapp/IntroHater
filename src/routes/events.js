const express = require('express');
const router = express.Router();
const eventsService = require('../services/events');
const installsService = require('../services/installs');
const { publicReadAuth, createRateLimiter } = require('../middleware/apiAuth');
const log = require('../utils/logger').api;

// Client telemetry ingest: POST /api/v1/events
//
// First-party clients (the Stremio addon, the browser extension, the
// media-server plugins) report the moments the server cannot observe
// on its own — above all playback starts and actual skips in the
// player. Auth matches the public read routes: a real API key, the
// built-in public client key, or (while PUBLIC_READ_ENABLED) fully
// keyless. These are anonymous telemetry: identity is the rotating
// daily visitor hash the events service derives, never an account.
//
// Body: { type: 'play' | 'skip', videoId, client?, clientVersion?,
//         segmentId?, segmentType?, durationSec?, installToken? }
// installToken is the client's anonymous install token (Analytics
// Addition 3): when present and well-formed, the installs service
// records the sighting under the same client family the event is
// recorded with. It is never stored on the event itself.
// Only play and skip are accepted from clients; every other event
// type is recorded server-side where it is actually observed.
// Validation is deliberately strict (the events service re-validates
// everything) and the route is rate-limited per identity/IP, so the
// endpoint cannot be used to flood the events collection.

const eventsLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: parseInt(process.env.EVENTS_RATE_LIMIT, 10) || 600,
    message: { error: 'Too many requests, please try again later.' }
});

const CLIENT_EVENT_TYPES = ['play', 'skip'];

router.post('/events', publicReadAuth, eventsLimiter, (req, res) => {
    try {
        const body = req.body || {};
        if (!CLIENT_EVENT_TYPES.includes(body.type)) {
            return res.status(400).json({ error: "type must be 'play' or 'skip'" });
        }
        if (typeof body.videoId !== 'string' || !body.videoId) {
            return res.status(400).json({ error: 'videoId is required' });
        }
        const client = typeof body.client === 'string' && eventsService.CLIENT_TYPES.includes(body.client.toLowerCase())
            ? body.client.toLowerCase()
            : undefined;
        eventsService.recordFromRequest({
            type: body.type,
            videoId: body.videoId,
            client,
            clientVersion: typeof body.clientVersion === 'string' ? body.clientVersion : undefined,
            segmentId: body.segmentId,
            segmentType: body.segmentType,
            durationSec: body.durationSec !== undefined ? body.durationSec : body.duration,
            endpoint: '/api/v1/events'
        }, req, '/api/v1/events');
        if (typeof body.installToken === 'string') {
            installsService.touch(body.installToken, client || eventsService.clientFor(req, '/api/v1/events'));
        }
        res.status(202).json({ accepted: true });
    } catch (error) {
        log.error({ err: error }, 'Error recording client event');
        res.status(500).json({ error: 'Failed to record event' });
    }
});

module.exports = router;
