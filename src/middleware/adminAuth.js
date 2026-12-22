const { createHmac, timingSafeEqual } = require('crypto');
const { getTokenSecret } = require('../utils/auth');

// Admin session auth (arch plan item 5).
//
// Replaces the old scheme where docs/admin.html kept the raw
// ADMIN_PASSWORD in a JS variable and POSTed it in the body of every
// /api/admin/* call. Now POST /api/admin/login exchanges the password
// ONCE for a signed, httpOnly session cookie; the password never
// appears in any other request.
//
// Token format: base64url(JSON payload) + '.' + base64url(HMAC-SHA256).
// The signing key is derived from getTokenSecret() — the B-7 secret
// treatment (TOKEN_SECRET env, otherwise one ephemeral per-boot secret,
// never a hard-coded fallback) — domain-separated so admin sessions
// can't be confused with any other token signed by the same secret.
// Sessions therefore die on server restart when TOKEN_SECRET is unset,
// which is the safe direction.

const COOKIE_NAME = 'ih_admin_session';
const SESSION_TTL_MS = parseInt(process.env.ADMIN_SESSION_TTL_MS, 10) || 8 * 60 * 60 * 1000; // 8h

function getSessionKey() {
    return createHmac('sha256', getTokenSecret()).update('introhater-admin-session-v1').digest();
}

function sign(payloadB64) {
    return createHmac('sha256', getSessionKey()).update(payloadB64).digest('base64url');
}

function createAdminSessionToken(now = Date.now()) {
    const payload = { v: 1, role: 'admin', iat: now, exp: now + SESSION_TTL_MS };
    const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${payloadB64}.${sign(payloadB64)}`;
}

function verifyAdminSessionToken(token, now = Date.now()) {
    if (typeof token !== 'string') return false;
    const dot = token.indexOf('.');
    if (dot <= 0) return false;
    const payloadB64 = token.slice(0, dot);
    const presented = Buffer.from(token.slice(dot + 1));
    const expected = Buffer.from(sign(payloadB64));
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return false;
    let payload;
    try {
        payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    } catch {
        return false;
    }
    return payload && payload.v === 1 && payload.role === 'admin'
        && typeof payload.exp === 'number' && payload.exp > now;
}

function parseCookies(req) {
    const header = req.headers && req.headers.cookie;
    const out = {};
    if (!header) return out;
    for (const part of header.split(';')) {
        const eq = part.indexOf('=');
        if (eq < 0) continue;
        const name = part.slice(0, eq).trim();
        if (!name) continue;
        try {
            out[name] = decodeURIComponent(part.slice(eq + 1).trim());
        } catch {
            out[name] = part.slice(eq + 1).trim();
        }
    }
    return out;
}

function hasAdminSession(req) {
    return verifyAdminSessionToken(parseCookies(req)[COOKIE_NAME]);
}

function cookieOptions(req) {
    return {
        httpOnly: true,
        secure: !!(req.secure || process.env.NODE_ENV === 'production'),
        sameSite: 'lax',
        path: '/',
    };
}

function setAdminSessionCookie(req, res) {
    res.cookie(COOKIE_NAME, createAdminSessionToken(), {
        ...cookieOptions(req),
        maxAge: SESSION_TTL_MS,
    });
}

function clearAdminSessionCookie(req, res) {
    res.cookie(COOKIE_NAME, '', { ...cookieOptions(req), maxAge: 0 });
}

// Fail closed: when ADMIN_PASSWORD is not configured, every password
// check must reject. (Regression history: the pre-B-fix inline checks
// `password !== ADMIN_PASS` passed when both were undefined — omitting
// `password` from the request body authenticated successfully on any
// deployment where the env var was missing.) Constant-time comparison
// to avoid leaking the password through response timing. The env var
// is read at call time so rotation never needs a code change.
function isAdminPasswordValid(password) {
    const adminPass = process.env.ADMIN_PASSWORD;
    if (!adminPass || typeof password !== 'string' || password.length === 0) return false;
    const candidate = Buffer.from(password);
    const expected = Buffer.from(adminPass);
    return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

// The OIDC admin path that already exists for the API-key console
// (src/routes/apiKeys.js requireAdmin): an Auth0-authenticated user
// whose email is in ADMIN_EMAILS, or whose GitHub id is in
// ADMIN_GITHUB_IDS, is an admin. Kept as an alternative to the session
// cookie so the two admin surfaces behave identically. Inert when OIDC
// is not configured (req.oidc absent) or the env lists are empty.
function isOidcAdmin(req) {
    if (!req.oidc || typeof req.oidc.isAuthenticated !== 'function' || !req.oidc.isAuthenticated()) {
        return false;
    }
    const user = req.oidc.user;
    if (!user) return false;
    const adminEmails = (process.env.ADMIN_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
    const adminGithubIds = (process.env.ADMIN_GITHUB_IDS || '').split(',').map((id) => id.trim()).filter(Boolean);
    const githubId = user.sub && user.sub.includes('|') ? user.sub.split('|')[1] : undefined;
    // The email path requires a VERIFIED email, compared
    // case-insensitively — the same standard requireAdmin enforces in
    // src/routes/apiKeys.js (F10). An unverified profile email is
    // attacker-controlled at some providers.
    return !!((user.email && user.email_verified === true
            && adminEmails.includes(String(user.email).trim().toLowerCase()))
        || (githubId && adminGithubIds.includes(githubId)));
}

function isAdminRequest(req) {
    return hasAdminSession(req) || isOidcAdmin(req);
}

// Guard for every /api/admin/* route except login/logout/session.
function requireAdminSession(req, res, next) {
    if (isAdminRequest(req)) return next();
    return res.status(401).json({ error: 'Unauthorized' });
}

module.exports = {
    COOKIE_NAME,
    SESSION_TTL_MS,
    createAdminSessionToken,
    verifyAdminSessionToken,
    parseCookies,
    hasAdminSession,
    setAdminSessionCookie,
    clearAdminSessionCookie,
    isAdminPasswordValid,
    isOidcAdmin,
    isAdminRequest,
    requireAdminSession,
};
