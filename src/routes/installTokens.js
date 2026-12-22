// Opaque install token endpoints (Design Proposal 2, approved 2026-12-17).
//
// POST /api/install-tokens        — register a validated config, get a token
// GET  /api/install-tokens        — list the signed-in user's tokens
// POST /api/install-tokens/revoke — revoke by token (possession is the
//                                   authority, same as the link itself) or
//                                   by id with a signed-in session
//
// The service fails closed without CONFIG_ENCRYPTION_KEY; that surfaces
// here as a plain 503 so the configure page can fall back to a legacy link.

const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const installTokens = require('../services/install-tokens');
const eventsService = require('../services/events');
const { SECURITY } = require('../config/constants');
const log = require('../utils/logger').child({ component: '[InstallTokens]' });

const tokenLimiter = rateLimit({
    windowMs: SECURITY.RATE_LIMITS.SUBMIT.WINDOW_MS,
    max: SECURITY.RATE_LIMITS.SUBMIT.MAX_REQUESTS,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later.' }
});

function sessionSub(req) {
    if (req.oidc && typeof req.oidc.isAuthenticated === 'function' && req.oidc.isAuthenticated()) {
        return req.oidc.user && req.oidc.user.sub ? req.oidc.user.sub : null;
    }
    return null;
}

function sendServiceError(res, err) {
    if (err && err.code === 'CONFIG_ENCRYPTION_KEY_MISSING') {
        return res.status(503).json({ error: 'Protected install links are not available on this server yet.' });
    }
    if (err && err.code === 'INVALID_CONFIG') {
        return res.status(400).json({ error: 'That configuration does not contain a usable debrid provider.' });
    }
    log.error({ err }, 'Install token endpoint failed');
    return res.status(500).json({ error: 'Something went wrong creating the install link.' });
}

router.post('/install-tokens', tokenLimiter, async (req, res) => {
    const { config } = req.body || {};
    if (typeof config !== 'string' || !config) {
        return res.status(400).json({ error: 'A configuration is required.' });
    }
    try {
        const { token, providers, createdAt } = await installTokens.createToken(config, { ownerSub: sessionSub(req) });
        // An install-token creation is a completed install: the user
        // finished configuring and generated their install link. The
        // token itself is never recorded, only its daily hash.
        eventsService.recordFromRequest({
            type: 'configure',
            signal: 'install-token',
            endpoint: '/api/install-tokens',
            client: 'stremio',
            status: 201,
            visitor: eventsService.visitorHashForActor('tok:' + token)
        }, req, '/api/install-tokens');
        res.status(201).json({
            token,
            providers,
            createdAt,
            manifestPath: `/t/${token}/manifest.json`
        });
    } catch (err) {
        sendServiceError(res, err);
    }
});

router.get('/install-tokens', async (req, res) => {
    const sub = sessionSub(req);
    if (!sub) return res.status(401).json({ error: 'Sign in to see your install links.' });
    try {
        const tokens = await installTokens.listTokensForOwner(sub);
        res.json({ tokens });
    } catch (err) {
        sendServiceError(res, err);
    }
});

router.post('/install-tokens/revoke', tokenLimiter, async (req, res) => {
    const { token, id } = req.body || {};
    try {
        if (typeof token === 'string' && token) {
            const revoked = await installTokens.revokeToken(token);
            return res.json({ revoked });
        }
        if (typeof id === 'string' && id) {
            const sub = sessionSub(req);
            if (!sub) return res.status(401).json({ error: 'Sign in to revoke this link.' });
            const revoked = await installTokens.revokeTokenById(sub, id);
            return res.json({ revoked });
        }
        return res.status(400).json({ error: 'Pass a token or a token id.' });
    } catch (err) {
        sendServiceError(res, err);
    }
});

module.exports = router;
