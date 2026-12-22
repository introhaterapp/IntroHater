const rateLimit = require('express-rate-limit');
const apiKeyService = require('../services/apiKey');
const harvestGuard = require('../services/harvest-guard');


const ALLOWED_PUBLIC_KEYS = {
    'introhater_mpv_client': {
        name: 'MPV Plugin Client',
        permissions: ['read:segments'],
        isAdminKey: false
    }
};


// The app sits behind Cloudflare and Caddy with no trust-proxy setting,
// so req.ip is the proxy, not the caller. Cloudflare's connecting-IP
// header is the real caller; X-Forwarded-For is the fallback.
function clientIp(req) {
    const cf = req.headers && req.headers['cf-connecting-ip'];
    if (cf) return String(cf).trim();
    const xff = req.headers && req.headers['x-forwarded-for'];
    if (xff) return String(xff).split(',')[0].trim();
    return req.ip || null;
}

// Harvest tracking for identities the per-key guard cannot see
// (anonymous reads, the shared public key): bucket by caller IP at
// episode granularity. Returns true when the bucket is blocked and
// the request has been answered with 429.
function guardIpBucket(req, res) {
    const ip = clientIp(req);
    if (!ip) return false;
    if (harvestGuard.isBlockedIp(ip)) {
        res.status(429).json({ error: 'Too many requests: bulk harvesting pattern detected. If this is a mistake, contact the IntroHater team.' });
        return true;
    }
    const oldSend = res.send;
    res.send = function () {
        try { harvestGuard.observeIp(ip, req.originalUrl); } catch { /* guard must never break a request */ }
        return oldSend.apply(this, arguments);
    };
    return false;
}

const apiKeyAuth = async (req, res, next) => {
    try {

        const apiKey = req.headers['x-api-key'];

        if (!apiKey) {
            return res.status(401).json({ error: 'API key is required' });
        }


        if (ALLOWED_PUBLIC_KEYS[apiKey]) {
            if (guardIpBucket(req, res)) return;

            req.apiKey = {
                _id: `public_key_${apiKey}`,
                key: apiKey,
                ...ALLOWED_PUBLIC_KEYS[apiKey]
            };
            next();
            return;
        }

        
        const startTime = Date.now();
        const keyDetails = await apiKeyService.validateApiKey(apiKey);

        if (!keyDetails) {
            return res.status(401).json({ error: 'Invalid or expired API key' });
        }

        // Permission enforcement lives in requirePermission (per-route),
        // which runs after this middleware — see below.

        req.apiKey = keyDetails;

        if (harvestGuard.isBlocked(String(keyDetails._id))) {
            return res.status(429).json({ error: 'API key suspended: bulk harvesting pattern detected. If this is a mistake, contact the IntroHater team.' });
        }


        const oldSend = res.send;
        res.send = function () {
            const responseTime = Date.now() - startTime;

            
            apiKeyService.trackUsage(
                keyDetails._id,
                req.originalUrl,
                responseTime,
                res.statusCode
            ).catch(err => console.error('Error tracking API usage:', err));

            try { harvestGuard.observe(String(keyDetails._id), req.originalUrl); } catch { /* guard must never break a request */ }

            return oldSend.apply(this, arguments);
        };

        next();
    } catch (error) {
        console.error('API key authentication error:', error);
        res.status(500).json({ error: 'Authentication error' });
    }
};


// Phase 0 — keyless public reads, gated by PUBLIC_READ_ENABLED (default
// off). Used only on the two read routes in src/routes/v1.js. When the
// flag is on and the request carries NO x-api-key header, the request
// gets a synthetic anonymous identity whose _id is null on purpose:
// createRateLimiter's keyGenerator falls back to req.ip for a falsy _id,
// so anonymous traffic is bucketed per IP instead of joining the single
// shared bucket behind the built-in public key (docs/RATE-LIMITS.md
// flag #3). Any presented key — valid, invalid, or the public key — is
// delegated to apiKeyAuth and validated exactly as before. When the flag
// is off this is apiKeyAuth, byte for byte.
const publicReadAuth = (req, res, next) => {
    if (process.env.PUBLIC_READ_ENABLED === 'true' && !req.headers['x-api-key']) {
        if (guardIpBucket(req, res)) return;
        req.apiKey = {
            _id: null,
            key: null,
            name: 'Public anonymous read',
            permissions: ['read:segments'],
            isAdminKey: false,
            isPublicAnonymous: true
        };
        return next();
    }
    return apiKeyAuth(req, res, next);
};


const createRateLimiter = (options = {}) => {
    const defaultOptions = {
        windowMs: parseInt(process.env.API_RATE_WINDOW_MS) || 15 * 60 * 1000,
        max: parseInt(process.env.API_RATE_LIMIT) || 100,
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator: (req) => {
            return req.apiKey?._id?.toString() || req.ip;
        },
        skip: (req) => {
            
            return req.apiKey?.isAdminKey === true;
        },
        handler: (req, res) => {
            res.status(429).json({
                error: 'Too many requests, please try again later.'
            });
        }
    };

    return rateLimit({ ...defaultOptions, ...options });
};


const requirePermission = (permissions) => {
    if (!Array.isArray(permissions)) {
        permissions = [permissions];
    }

    // Enforcement happens here, per-route, because apiKeyAuth runs earlier
    // (router.use) — before any route declares its required permissions.
    // The previous design only stashed req.requiredPermissions for
    // apiKeyAuth to check, but apiKeyAuth had already run by then, so the
    // check never fired and any valid key could call any route.
    return (req, res, next) => {
        req.requiredPermissions = permissions;

        if (!req.apiKey) {
            return res.status(401).json({ error: 'API key is required' });
        }

        const granted = req.apiKey.permissions || [];
        const hasPermission = permissions.every(permission =>
            granted.includes(permission)
        );

        if (!hasPermission) {
            return res.status(403).json({ error: 'Insufficient permissions for this API' });
        }

        next();
    };
};


const validateAdminAccess = (req, res, next) => {
    try {
        if (!req.oidc || !req.oidc.isAuthenticated()) {
            return res.status(401).json({ error: 'Authentication required' });
        }

        const adminEmails = (process.env.ADMIN_EMAILS || '').split(',').map(email => email.trim().toLowerCase()).filter(Boolean);
        if (!adminEmails.length) {
            console.error('No admin emails configured');
            return res.status(500).json({ error: 'Server configuration error' });
        }

        // Verified email + case-insensitive match, same standard as
        // the other admin paths (F10).
        if (!req.oidc.user?.email || req.oidc.user.email_verified !== true
            || !adminEmails.includes(String(req.oidc.user.email).trim().toLowerCase())) {
            return res.status(403).json({ error: 'Admin access required' });
        }

        next();
    } catch (error) {
        console.error('Admin validation error:', error);
        res.status(500).json({ error: 'Admin validation failed' });
    }
};

module.exports = {
    apiKeyAuth,
    publicReadAuth,
    createRateLimiter,
    requirePermission,
    validateAdminAccess,
    clientIp,
    ALLOWED_PUBLIC_KEYS
};