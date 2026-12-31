

const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const axios = require('axios');

const skipService = require('../services/skip-service');
const absenceAssertions = require('../services/absence-assertions');
const userService = require('../services/user-service');
const { requireDebridAuth: requireRdAuth, verifyDebridKey, DEBRID_PROVIDERS, sessionOrDebridAuth } = require('../middleware/debridAuth');
const { generateUserToken, verifyUserToken } = require('../utils/auth');
const { isValidVideoId, isValidImdbId, isIntInRange, cleanLabelText, MAX_SEGMENT_END } = require('../utils/validate');
const eventsService = require('../services/events');

// Session probe for the contribute page: lets it offer the sign-in route
// and submit under the account identity when a session exists.
router.get('/auth/session', (req, res) => {
    const authed = req.oidc && typeof req.oidc.isAuthenticated === 'function' && req.oidc.isAuthenticated();
    if (!authed) return res.json({ authenticated: false });
    const u = req.oidc.user || {};
    // Remember the account's display name for the public
    // leaderboard (arm108): the users collection never stored one,
    // and this probe is where the signed-in profile passes
    // through. Fire and forget; a stats write must never fail
    // the probe.
    if (u.sub && u.name) {
        userService.updateUserStats(u.sub, { displayName: u.name }).catch(() => { });
    }
    res.json({ authenticated: true, user: { sub: u.sub, name: u.name || null, email: u.email || null } });
});

const rateLimit = require('express-rate-limit');
const { SECURITY } = require('../config/constants');
const { clientIp } = require('../middleware/apiAuth');

// The app sits behind Cloudflare + Caddy with no trust-proxy, so
// req.ip is the proxy for every request — express-rate-limit's
// default keying would put ALL users in one shared bucket (the
// REPORT limit is 5 per 15 minutes, total). Key by the debrid
// identity when auth ran first, else by the real client IP from
// the proxy headers (Loop 5).
const identityKey = (req) => req.userId ? 'user:' + req.userId : 'ip:' + clientIp(req);

// Arch plan item 5: the SUBMIT / REPORT limits existed in
// SECURITY.RATE_LIMITS but were never wired to a route — these
// endpoints sat only under the global 5000/hr limit. They are now
// enforced at the sizes the constants always described (both flows
// are human-paced: a person submits or reports a segment a handful
// of times per sitting). /generate-token mints the one-time
// track/skip tokens, so it gets the SUBMIT size as well. /track/skip
// deliberately keeps only the global limit: it fires once per real
// skip during playback, and its one-time-token check is the actual
// abuse control (decision D-1).
const submitLimiter = rateLimit({
    windowMs: SECURITY.RATE_LIMITS.SUBMIT.WINDOW_MS,
    max: SECURITY.RATE_LIMITS.SUBMIT.MAX_REQUESTS,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: identityKey,
    message: { error: 'Too many requests, please try again later.' }
});
const reportLimiter = rateLimit({
    windowMs: SECURITY.RATE_LIMITS.REPORT.WINDOW_MS,
    max: SECURITY.RATE_LIMITS.REPORT.MAX_REQUESTS,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: identityKey,
    message: { error: 'Too many requests, please try again later.' }
});

// Absence assertions through the session door (arm137, Live Mark
// Phase 2): POST /api/submit learns the { absent: true, label }
// shape the device and API-key doors of POST /api/v1/segments
// already take. The assertion routes to the same absence service,
// lands in the same episodeAbsences flow and moderation queue,
// and answers in this route's dialect ({ success, absence } on
// 201, { success: false, conflict, error } on 409). Two things
// differ from the segment path below: an absence assertion is a
// claim made under the contributor's own account, so it requires
// the site session itself (a debrid key alone is not enough), and
// it never moves the contributor's segment stats, matching the
// other doors. The route's submit limiter already covers it.
async function handleSessionAbsence(req, res) {
    const authed = req.oidc && typeof req.oidc.isAuthenticated === 'function' && req.oidc.isAuthenticated();
    if (!authed) {
        return res.status(401).json({ success: false, error: 'Sign in to send this in.' });
    }
    const { imdbID, season, episode, label } = req.body || {};
    if (!isValidImdbId(imdbID)) {
        return res.status(400).json({ success: false, error: "That show ID doesn't look right — it should be an IMDb ID like tt0903747." });
    }
    const hasSeason = season !== undefined && season !== null && season !== '';
    const hasEpisode = episode !== undefined && episode !== null && episode !== '';
    if (!hasSeason || !hasEpisode) {
        return res.status(400).json({ success: false, error: 'An absence report needs one specific episode, with its season and episode numbers.' });
    }
    if (!isIntInRange(Number(season), 0, 999) || !isIntInRange(Number(episode), 0, 9999)) {
        return res.status(400).json({ success: false, error: 'Season and episode must be whole numbers, given together.' });
    }
    const fullId = `${imdbID}:${Number(season)}:${Number(episode)}`;
    try {
        const result = await absenceAssertions.submitAbsence({ fullId, label, userId: req.userId });
        if (result.conflict) {
            const cleanLabel = absenceAssertions.normalizeLabel(label);
            return res.status(409).json({
                success: false,
                conflict: result.conflict,
                error: result.conflict === 'verified-exists'
                    ? `A verified ${cleanLabel} already exists for this episode.`
                    : 'Someone already reported that. Thanks.'
            });
        }
        eventsService.recordFromRequest({
            type: 'submit',
            videoId: fullId,
            segmentType: result.assertion.label,
            endpoint: '/api/submit'
        }, req, '/api/submit');
        return res.status(201).json({
            success: true,
            absence: {
                id: String(result.assertion._id),
                videoId: fullId,
                label: result.assertion.label,
                status: 'pending'
            }
        });
    } catch (error) {
        if (error && error.isValidationError) {
            return res.status(400).json({ success: false, error: error.message });
        }
        console.error('[Submit] Absence error:', error);
        return res.status(500).json({ success: false, error: 'Failed to submit absence report' });
    }
}


/**
 * @swagger
 * /api/report:
 *   post:
 *     summary: Report a bad segment
 *     tags: [User]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             allOf:
 *               - $ref: '#/components/schemas/DebridKeyField'
 *               - type: object
 *                 required: [videoId]
 *                 properties:
 *                   videoId:
 *                     type: string
 *                     example: tt0903747:1:1
 *                   segmentIndex:
 *                     type: integer
 *                     default: 0
 *                   reason:
 *                     type: string
 *     responses:
 *       200:
 *         description: Report recorded
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 message: { type: string }
 *       400:
 *         description: Missing videoId or debrid key
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/report', requireRdAuth, reportLimiter, async (req, res) => {
    try {
        const { videoId, reason, segmentIndex } = req.body || {};
        if (!videoId) return res.status(400).json({ success: false, error: "Video ID required" });
        if (!isValidVideoId(videoId)) return res.status(400).json({ success: false, error: "Invalid video ID" });
        if (segmentIndex !== undefined && !isIntInRange(segmentIndex, 0, 1000)) {
            return res.status(400).json({ success: false, error: "Invalid segment index" });
        }
        if (reason !== undefined && (typeof reason !== 'string' || reason.length > 500)) {
            return res.status(400).json({ success: false, error: "Invalid reason" });
        }

        const userId = req.userId;
        console.log(`[Report] User ${userId.substr(0, 6)} reported ${videoId} (Seg: ${segmentIndex || 0}): ${reason || 'No reason'}`);

        await skipService.reportSegment(videoId, segmentIndex || 0, req.userId);
        await userService.updateUserStats(userId, { votes: -1, videoId: videoId });

        eventsService.recordFromRequest({
            type: 'vote',
            vote: 'report',
            videoId,
            endpoint: '/api/report'
        }, req, '/api/report');

        res.json({ success: true, message: "Issue reported. Thank you!" });
    } catch (error) {
        console.error('[Report] Error:', error);
        res.status(500).json({ success: false, error: "Failed to record report" });
    }
});


/**
 * @swagger
 * /api/submit:
 *   post:
 *     summary: Submit a skip segment (integrator endpoint)
 *     description: |
 *       Contributes a segment to the community database. The contributor identity is derived from the debrid key.
 *       Duplicate segments (within 1s of an existing one for the same video) are not stored again and do not
 *       count toward the contributor's stats: the response is `success: true` with `duplicate: true` and
 *       `segment: null`. A newly stored segment returns the segment and increments the contributor's stats.
 *     tags: [Segments]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             allOf:
 *               - $ref: '#/components/schemas/DebridKeyField'
 *               - type: object
 *                 required: [imdbID, start, end]
 *                 properties:
 *                   imdbID:
 *                     type: string
 *                     example: tt0903747
 *                     description: IMDb ID of the series or movie. Combine with season/episode for an episode segment.
 *                   season:
 *                     type: integer
 *                     example: 1
 *                   episode:
 *                     type: integer
 *                     example: 1
 *                   start:
 *                     type: number
 *                     example: 0
 *                   end:
 *                     type: number
 *                     example: 92.5
 *                   label:
 *                     type: string
 *                     default: Intro
 *                     example: Intro
 *                   absent:
 *                     type: boolean
 *                     default: false
 *                     description: Session-only absence assertion (arm137). With absent set to true and no times, asserts the episode has no segment of the given label (Intro, Recap or Credits only). Requires the site session. Returns 201 with an absence object, or 409 when a verified segment exists or an assertion is already on file.
 *                   applyToSeries:
 *                     type: boolean
 *                     default: false
 *                     description: Apply this segment to every episode of the series.
 *           example:
 *             rdKey: YOUR_DEBRID_KEY
 *             imdbID: tt0903747
 *             season: 1
 *             episode: 1
 *             start: 0
 *             end: 92.5
 *             label: Intro
 *     responses:
 *       200:
 *         description: Segment stored, or flagged as a duplicate with a null segment when it already existed
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 duplicate: { type: boolean }
 *                 segment:
 *                   $ref: '#/components/schemas/Segment'
 *       400:
 *         description: Missing required fields, invalid start/end times, or debrid key
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       401:
 *         description: Invalid debrid key
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/submit', submitLimiter, sessionOrDebridAuth, async (req, res) => {
    try {
        // The absence shape carries no times, so it branches
        // before the segment validation below (arm137).
        if ((req.body || {}).absent === true) {
            return await handleSessionAbsence(req, res);
        }
        const { imdbID, season, episode, start, end, label, applyToSeries, sourceDuration } = req.body || {};
        if (!imdbID || start === undefined || end === undefined) {
            return res.status(400).json({ success: false, error: "Something's missing — we need the show, a start time, and an end time." });
        }

        // imdbID used to be checked for presence only: an object body
        // value reached imdbID.includes() below and threw, and a junk
        // string became a junk fullId in the database.
        if (!isValidImdbId(imdbID)) {
            return res.status(400).json({ success: false, error: "That show ID doesn't look right — it should be an IMDb ID like tt0903747." });
        }

        const hasSeason = season !== undefined && season !== null && season !== '';
        const hasEpisode = episode !== undefined && episode !== null && episode !== '';
        if (hasSeason !== hasEpisode
            || (hasSeason && !isIntInRange(Number(season), 0, 999))
            || (hasEpisode && !isIntInRange(Number(episode), 0, 9999))) {
            return res.status(400).json({ success: false, error: "Season and episode must be whole numbers, given together." });
        }

        const startTime = parseFloat(start);
        const endTime = parseFloat(end);
        if (isNaN(startTime) || isNaN(endTime) || startTime < 0 || endTime <= startTime || endTime > MAX_SEGMENT_END) {
            return res.status(400).json({ success: false, error: "Those times don't work — the end time must be after the start time." });
        }

        const cleanLabel = label === undefined ? 'Intro' : cleanLabelText(label);
        if (cleanLabel === null) {
            return res.status(400).json({ success: false, error: "That label doesn't work — keep it short and simple." });
        }

        const userId = req.userId;

        let fullId = imdbID;
        if (hasSeason && hasEpisode) {
            fullId = `${imdbID}:${Number(season)}:${Number(episode)}`;
        }

        // Strict boolean when the field is sent (a truthy string used
        // to fan a segment out to a whole series); absent stays absent.
        const toSeries = applyToSeries === undefined ? undefined : applyToSeries === true;
        if (toSeries) {
            console.log(`[Submit] User ${userId.substr(0, 6)} submitted GLOBAL SERIES SKIP ${start}-${end}s for ${imdbID}`);
        } else {
            console.log(`[Submit] User ${userId.substr(0, 6)} submitted ${start}-${end}s for ${fullId}`);
        }

        // Phase 0 WS3 (restored in Loop 3): the service validator
        // throws for human submissions that break the shared rules —
        // surface that as a 400 with the reason instead of a 500.
        let newSeg;
        try {
            newSeg = await skipService.addSkipSegment(fullId, startTime, endTime, cleanLabel, userId, toSeries, { sourceDuration });
        } catch (err) {
            if (err && err.isValidationError) {
                return res.status(400).json({ success: false, error: err.message });
            }
            throw err;
        }

        // Times were already validated above, so a null segment here means the
        // service rejected it as a duplicate. Report it as a duplicate and do
        // not count it toward the contributor's stats.
        if (!newSeg) {
            return res.json({ success: true, duplicate: true, segment: null });
        }

        eventsService.recordFromRequest({
            type: 'submit',
            videoId: fullId,
            segmentType: cleanLabel,
            durationSec: endTime - startTime,
            endpoint: '/api/submit'
        }, req, '/api/submit');

        await userService.updateUserStats(userId, { segments: 1 });

        res.json({ success: true, segment: newSeg });
    } catch (error) {
        console.error('[Submit] Error:', error);
        res.status(500).json({ success: false, error: "Failed to submit segment" });
    }
});


/**
 * @swagger
 * /api/generate-token:
 *   post:
 *     summary: Issue a user token for skip tracking
 *     description: |
 *       Returns a one-time token bound to `userId`. Present it once to `POST /api/track/skip`;
 *       the token's nonce is consumed on first successful use, so generate a fresh token per tracking call.
 *       Authenticate with either the server `API_KEY` (x-api-key header) or a valid debrid key in the body.
 *     tags: [User]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [userId]
 *             properties:
 *               userId:
 *                 type: string
 *               rdKey:
 *                 type: string
 *                 description: Debrid key (alternative to the x-api-key header).
 *     responses:
 *       200:
 *         description: The issued token material
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 token: { type: string }
 *                 timestamp: { type: integer, format: int64 }
 *                 nonce: { type: string }
 *       401:
 *         description: No valid credential supplied
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/generate-token', submitLimiter, async (req, res) => {
    const { userId, rdKey, provider, key } = req.body || {};
    const apiKey = req.headers['x-api-key'];
    const serverKey = process.env.API_KEY;

    // Fail closed. Two credential paths, and the token's userId is derived
    // from whichever credential validated - never taken on trust from the
    // request body alone. (The previous check compared the header against
    // process.env.API_KEY even when API_KEY was unset, so undefined !==
    // undefined was false and unauthenticated requests minted tokens for
    // arbitrary userIds.)
    let authorizedUserId = null;

    if (serverKey && typeof apiKey === 'string' && apiKey.length > 0) {
        const a = Buffer.from(apiKey);
        const b = Buffer.from(serverKey);
        if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
            // The holder of the server key vouches for the body userId.
            if (typeof userId !== 'string' || !userId) {
                return res.status(400).json({ error: "userId is required" });
            }
            authorizedUserId = userId;
        }
    }

    // Debrid path: any of the four providers /api/submit accepts (this
    // endpoint used to take Real-Debrid only — a leftover, not a policy).
    // Body accepts { provider, key }, with { rdKey } kept as shorthand for
    // a Real-Debrid key. RD binds to the account username as before; the
    // other providers bind to the keyed hash, the same derivation the
    // debrid middleware uses for contributor identity.
    const debridKey = key || rdKey;
    const debridProvider = (typeof provider === 'string' && provider ? provider : 'realdebrid').toLowerCase();
    if (!authorizedUserId && debridKey) {
        if (!DEBRID_PROVIDERS[debridProvider]) {
            return res.status(400).json({ error: "Unknown debrid provider" });
        }
        if (debridProvider === 'realdebrid') {
            try {
                const rdRes = await axios.get('https://api.real-debrid.com/rest/1.0/user', {
                    headers: { 'Authorization': `Bearer ${debridKey}` },
                    timeout: 5000
                });
                const rdUser = rdRes && rdRes.data && (rdRes.data.username || rdRes.data.id);
                if (!rdUser) {
                    return res.status(401).json({ error: "Invalid RD Key" });
                }
                // Bind the token to the Real-Debrid account itself, so a valid
                // key can only mint tokens for its own account identity.
                authorizedUserId = `rd:${rdUser}`;
            } catch {
                return res.status(401).json({ error: "Invalid RD Key" });
            }
        } else {
            const valid = await verifyDebridKey(debridProvider, debridKey).catch(() => false);
            if (!valid) {
                return res.status(401).json({ error: "Invalid debrid key" });
            }
            const prefix = { torbox: 'tb', premiumize: 'pm', alldebrid: 'ad' }[debridProvider];
            authorizedUserId = `${prefix}:${crypto.createHash('sha256').update(String(debridKey)).digest('hex').substring(0, 32)}`;
        }
    }

    if (!authorizedUserId) {
        return res.status(401).json({ error: "Unauthorized" });
    }

    const tokenData = generateUserToken(authorizedUserId);
    await userService.storeUserToken(authorizedUserId, tokenData.token, tokenData.timestamp, tokenData.nonce);
    res.json({ ...tokenData, userId: authorizedUserId });
});


/**
 * @swagger
 * /api/track/skip:
 *   post:
 *     summary: Record time saved by a skip
 *     description: |
 *       Adds `duration` seconds to the user's (and the global) saved-time totals.
 *       Authenticate with a token from `POST /api/generate-token` — send just `userId` + `token`;
 *       the server verifies against the stored token record. Each token works once.
 *     tags: [User]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [userId, token, duration]
 *             properties:
 *               userId:
 *                 type: string
 *               token:
 *                 type: string
 *               duration:
 *                 type: number
 *                 example: 92.5
 *                 description: Seconds skipped.
 *     responses:
 *       200:
 *         description: Recorded
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *       400:
 *         description: Missing required fields
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       401:
 *         description: Invalid, expired, or already-used token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/track/skip', async (req, res) => {
  try {
    const { userId, token, duration } = req.body || {};
    // Optional event detail newer clients send alongside the saved
    // time; older clients send only { userId, token, duration } and
    // the event simply carries less. (Restored in Loop 3.)
    const { videoId: skipVideoId, segmentType: skipSegmentType, segmentId: skipSegmentId, client: skipClient } = req.body || {};
    let { timestamp, nonce } = req.body || {};

    if (!userId || !token || !duration) {
        return res.status(400).json({ error: "Missing required fields" });
    }

    if (typeof userId !== 'string' || typeof token !== 'string') {
        return res.status(400).json({ error: "Invalid fields" });
    }

    // duration used to flow into the saved-time totals as a raw
    // parseFloat: a NaN or negative value poisoned the totals.
    const durationSeconds = parseFloat(duration);
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > MAX_SEGMENT_END) {
        return res.status(400).json({ error: "Invalid duration" });
    }

    // verifyUserToken needs the timestamp/nonce the token was generated
    // with. Clients only hold the token itself, so fall back to the record
    // stored by /generate-token. Previously this called
    // verifyUserToken(userId, token) with those arguments missing, which
    // always returned false and made this endpoint permanently 401.
    if (!timestamp || !nonce) {
        const stored = await userService.getUserToken(userId);
        if (!stored || stored.token !== token) {
            return res.status(401).json({ error: "Invalid or expired token" });
        }
        timestamp = stored.timestamp;
        nonce = stored.nonce;
    }

    const isValid = verifyUserToken(userId, token, timestamp, nonce);
    if (!isValid) {
        return res.status(401).json({ error: "Invalid or expired token" });
    }

    await userService.incrementSavedTime(userId, durationSeconds);
    eventsService.recordFromRequest({
        type: 'skip',
        videoId: skipVideoId,
        segmentType: skipSegmentType,
        segmentId: skipSegmentId,
        client: eventsService.CLIENT_TYPES.includes(skipClient) ? skipClient : undefined,
        durationSec: durationSeconds,
        endpoint: '/api/track/skip',
        auth: 'debrid',
        // The reporter identity here is the token's userId (a debrid-
        // derived id), not anything in the request headers.
        visitor: eventsService.visitorHashForActor('user:' + userId)
    }, req, '/api/track/skip');
    res.json({ success: true });
  } catch (error) {
    console.error('[TrackSkip] Error:', error);
    res.status(500).json({ error: "Failed to record skip" });
  }
});

module.exports = router;
