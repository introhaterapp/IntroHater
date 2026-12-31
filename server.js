

require('dotenv').config();
const express = require('express');
const { redactUrl } = require('./src/utils/redact');
const axios = require('axios');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const helmet = require('helmet');
const hpp = require('hpp');
const { auth } = require('express-openid-connect');

const rateLimit = require('express-rate-limit');
const log = require('./src/utils/logger').server;


const { SECURITY, SERVER, validateEnv } = require('./src/config/constants');
const { getTokenSecret } = require('./src/utils/auth');


const ffmpeg = require('fluent-ffmpeg');
if (process.platform === 'win32') {
    try {
        const ffmpegPath = require('ffmpeg-static');
        const ffprobePath = require('ffprobe-static').path;
        ffmpeg.setFfmpegPath(ffmpegPath);
        ffmpeg.setFfprobePath(ffprobePath);
    } catch { log.info("Using system ffmpeg"); }
} else {
    ffmpeg.setFfmpegPath('ffmpeg');
    ffmpeg.setFfprobePath('ffprobe');
}


const indexerService = require('./src/services/indexer');
const wsTicker = require('./src/services/ws-ticker');


const apiRoutes = require('./src/routes/api');
const v1Routes = require('./src/routes/v1');
const prewarmService = require('./src/services/prewarm');
const clientEventsRoutes = require('./src/routes/events');
const apiKeyRoutes = require('./src/routes/apiKeys');
const installTokenRoutes = require('./src/routes/installTokens');
const hlsRoutes = require('./src/routes/hls');
const addonRoutes = require('./src/routes/addon');
const swaggerUi = require('swagger-ui-express');
const swaggerSpec = require('./src/config/swagger-config');



const app = express();
const PORT = SERVER.PORT;
const PUBLIC_URL = SERVER.PUBLIC_URL || `http://127.0.0.1:${PORT}`;

// OIDC Configuration
const config = {
    authRequired: false,
    auth0Logout: true,
    // B-7: no hard-coded fallback secret. getTokenSecret() returns
    // TOKEN_SECRET when set, otherwise an ephemeral per-boot secret with a
    // warning; validateEnv() refuses a real boot without TOKEN_SECRET.
    secret: getTokenSecret(),
    baseURL: PUBLIC_URL,
    clientID: process.env.AUTH0_CLIENT_ID,
    issuerBaseURL: process.env.AUTH0_ISSUER_BASE_URL,
};

// Global status for diagnostics
const oidcStatus = {
    configured: !!(config.clientID && config.issuerBaseURL),
    discovery: {
        status: 'pending',
        lastChecked: null,
        error: null,
        url: config.issuerBaseURL ? `${config.issuerBaseURL.replace(/\/$/, '')}/.well-known/openid-configuration` : null
    },
    config: {
        hasClientId: !!config.clientID,
        hasIssuer: !!config.issuerBaseURL,
        hasSecret: !!process.env.TOKEN_SECRET,
        baseURL: config.baseURL
    }
};

// Arch plan item 5: the OIDC login-adjacent pages (/login, /callback,
// /logout) are served by express-openid-connect itself and previously
// had no local rate limit at all. A generous human-scale limit blunts
// credential-stuffing loops without touching real sign-ins (Auth0
// applies its own upstream limits as well).
const oidcPageLimiter = rateLimit({
    windowMs: SECURITY.RATE_LIMITS.OIDC_PAGES.WINDOW_MS,
    max: SECURITY.RATE_LIMITS.OIDC_PAGES.MAX_REQUESTS,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many requests, please try again later." }
});
app.use(['/login', '/callback', '/logout'], oidcPageLimiter);

// auth router attaches /login, /logout, and /callback routes to the baseURL
if (config.clientID && config.issuerBaseURL) {
    app.use(auth(config));
    // Verify discovery endpoint asynchronously
    async function verifyOidcDiscovery(issuerBaseURL) {
        oidcStatus.discovery.lastChecked = new Date().toISOString();
        try {
            const discoveryURL = `${issuerBaseURL.replace(/\/$/, '')}/.well-known/openid-configuration`;
            log.info({ url: discoveryURL }, 'Verifying OIDC discovery...');
            const response = await axios.get(discoveryURL, { timeout: 5000 });
            if (response.status === 200) {
                log.info('✅ OIDC discovery successful');
                oidcStatus.discovery.status = 'success';
                oidcStatus.discovery.error = null;
            } else {
                log.warn(`⚠️ OIDC discovery returned status ${response.status}`);
                oidcStatus.discovery.status = 'warning';
                oidcStatus.discovery.error = `HTTP ${response.status}`;
            }
        } catch (e) {
            log.error({ err: e.message }, '❌ OIDC discovery failed. OIDC login will likely fail.');
            oidcStatus.discovery.status = 'failed';
            oidcStatus.discovery.error = e.message;
            if (e.response) {
                log.error({
                    status: e.response.status,
                    data: e.response.data
                }, 'OIDC Discovery Error Details');
                oidcStatus.discovery.details = {
                    status: e.response.status,
                    data: e.response.data
                };
            }
        }
    }
    verifyOidcDiscovery(config.issuerBaseURL);
} else {
    log.info('Auth0 (OIDC) not configured. API Console auth will be disabled.');
}


app.set('trust proxy', 1);


// Request log line via the pino logger (replaces morgan).
app.use((req, res, next) => {
    const startedAt = Date.now();
    res.on('finish', () => {
        log.info(`${req.ip || '-'} ${req.method} ${redactUrl(req.originalUrl)} ${res.statusCode} ${Date.now() - startedAt} ms - ${res.getHeader('content-length') || '-'}`);
    });
    next();
});

// Daily usage counters for the admin analytics dashboard
// (fire-and-forget; see src/services/daily-stats.js).
const dailyStatsService = require('./src/services/daily-stats');
const liveActivityService = require('./src/services/live-activity');
const visitorCountsService = require('./src/services/visitor-counts');
const eventsService = require('./src/services/events');
const installsService = require('./src/services/installs');
app.use((req, res, next) => {
    // Capture method + path NOW: Express routers rewrite req.path as
    // the request descends into a mount, so reading it at 'finish'
    // would see the stripped remainder (e.g. '/stats', not
    // '/api/stats') and misclassify the request.
    const method = req.method;
    const path = req.path;
    res.on('finish', () => {
        // req.apiKey is read at 'finish', after route auth middleware
        // has had its chance to validate a key for this request.
        // A browser prefetch (arm134: Astro warms page links on
        // hover) is not a visit: none of the three visit
        // recorders counts it, so the page-view and visitor
        // numbers stay honest.
        const prefetch = dailyStatsService.isPrefetchRequest(req, path);
        if (!prefetch) {
            dailyStatsService.recordRequest(method, path, dailyStatsService.isKeyedRequest(req));
            visitorCountsService.record(method, path, req);
            liveActivityService.record(method, path, req);
        }
        // Error visibility for the event analytics: every 4xx/5xx on
        // an API route becomes an error event (endpoint normalized so
        // ids/config blobs aggregate per route). Fire-and-forget.
        if (path.startsWith('/api/') && res.statusCode >= 400) {
            eventsService.recordFromRequest({
                type: 'error',
                endpoint: eventsService.normalizeEndpointPath(path),
                status: res.statusCode
            }, req, path);
        }
    });
    next();
});

// Install-token capture (Analytics Addition 3): a request carrying
// an anonymous install token — the ?it= parameter on the Stremio
// manifest URL the configure page generates, or the
// X-IH-Install-Token header on a plugin's API calls — records an
// install sighting. Flag-gated (INSTALL_TOKENS) and fire-and-forget
// inside the service; tokenless requests pass through untouched.
app.use((req, res, next) => {
    installsService.captureFromRequest(req);
    next();
});


app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net", "https://static.cloudflareinsights.com"],
            styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://cdn.jsdelivr.net"],
            fontSrc: ["'self'", "https://fonts.gstatic.com"],
            imgSrc: ["'self'", "data:", "https:"],
            connectSrc: ["'self'", "https://www.omdbapi.com", "wss:", "ws:"],
            frameSrc: ["'none'"],
            objectSrc: ["'none'"],
            baseUri: ["'self'"],
            formAction: ["'self'"],
            upgradeInsecureRequests: [],
        }
    },
    crossOriginEmbedderPolicy: false,
}));

// Page-scoped CSP unlock for the web player ONLY (owner-approved
// Dec 26, 2026). The player is a bring-your-own-addon surface: it
// must be able to fetch addon manifests and stream metadata from
// arbitrary https origins, load poster images from CDNs, and play
// remote https media (plus local-file blob URLs). Every other page
// keeps the strict global policy above byte-for-byte, and even on
// the player page script-src (and every directive not listed here)
// stays exactly the global value. The widened header is DERIVED
// from the header helmet just set for this request, replacing only
// the three named directives in place (and inserting media-src,
// which the global policy leaves unset so it falls back to
// default-src), so the two policies cannot silently drift apart.
const PLAY_PAGE_PATHS = new Set(['/play', '/play.html']);
const PLAY_CSP_OVERRIDES = {
    'connect-src': "connect-src 'self' https: wss: ws:",
    'img-src': "img-src 'self' https: data: blob:",
    'media-src': "media-src 'self' https: blob:",
    // The player's in-browser conversion engine is a WebAssembly
    // build of FFmpeg served from our own origin; compiling it
    // needs 'wasm-unsafe-eval' (not 'unsafe-eval': no JS eval is
    // permitted). The rest of the directive is the global value.
    'script-src': "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://cdn.jsdelivr.net https://static.cloudflareinsights.com"
};
app.use((req, res, next) => {
    if (!PLAY_PAGE_PATHS.has(req.path)) return next();
    const csp = res.getHeader('Content-Security-Policy');
    if (typeof csp === 'string') {
        const seen = new Set();
        const directives = csp.split(';').filter(Boolean).map((directive) => {
            const name = directive.trim().split(/\s+/, 1)[0];
            if (PLAY_CSP_OVERRIDES[name]) {
                seen.add(name);
                return PLAY_CSP_OVERRIDES[name];
            }
            return directive;
        });
        if (!seen.has('media-src')) {
            const imgIdx = directives.findIndex((d) => d.trim().startsWith('img-src'));
            if (imgIdx >= 0) directives.splice(imgIdx + 1, 0, PLAY_CSP_OVERRIDES['media-src']);
            else directives.push(PLAY_CSP_OVERRIDES['media-src']);
        }
        res.setHeader('Content-Security-Policy', directives.join(';'));
    }
    next();
});
app.use(hpp());

// Arch plan item 5: CORS split. The global policy stays permissive
// ('*') because Stremio clients and third-party players load the
// addon/manifest surface cross-origin by design. The admin API is the
// opposite case: it is cookie-authenticated and only ever called
// same-origin by docs/admin.html, so /api/admin/* reflects ONLY the
// site's own public origin, with credentials — a foreign origin gets
// no Access-Control-Allow-Origin at all and can neither read admin
// responses nor ride a logged-in admin's browser.
const publicCors = cors({
    origin: '*',
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE',
    preflightContinue: false,
    optionsSuccessStatus: 204
});
const adminCors = cors({
    origin: [PUBLIC_URL],
    credentials: true,
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE',
    preflightContinue: false,
    optionsSuccessStatus: 204
});
app.use('/api/admin', adminCors);
app.use((req, res, next) => {
    if (req.path.startsWith('/api/admin')) return next();
    return publicCors(req, res, next);
});

app.use(express.json({ limit: '1mb' }));


const globalLimiter = rateLimit({
    windowMs: SECURITY.RATE_LIMITS.GLOBAL.WINDOW_MS,
    max: SECURITY.RATE_LIMITS.GLOBAL.MAX_REQUESTS,
    message: { error: "Too many requests, please try again later." }
});
app.use('/api/', globalLimiter);




// Arch plan item 5: stock Swagger UI at /api-docs replaced the old
// hand-wrapped docs page. The /api.html URL now serves the API
// landing page (docs/api.html, static) again; it links onward to
// /api-docs for the full reference, so no redirect is needed.
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
    customSiteTitle: 'IntroHater API Docs',
    customfavIcon: '/favicon.ico',
    // Branded docs (arm126, design audit 1.8): the docs were the
    // one foreign surface on the domain, stock Swagger dark with
    // Swagger's own logo. The theme below is the site's own
    // system: paper ground, amber accent, Source Sans, the site's
    // radius and focus treatment, and the unified brand mark in
    // place of the Swagger logo (hidden here, inserted by the
    // custom JS). No API content changes.
    customCss: 'body { background: #f7f4ee; }'
        + ' .swagger-ui { color: #1d1a16; font-family: "Source Sans 3", "Segoe UI", system-ui, sans-serif; }'
        + ' .swagger-ui .topbar { background: #f7f4ee; border-bottom: 1px solid #e3ded4; padding: 10px 0; }'
        + ' .swagger-ui .topbar-wrapper { display: flex; align-items: center; }'
        + ' .swagger-ui .topbar-wrapper > a:not(.ih-brand):not(.ih-back) { display: none; }'
        + ' .swagger-ui .ih-brand { display: inline-flex; align-items: center; gap: 9px; color: #1d1a16; font-weight: 700; font-size: 16px; letter-spacing: -0.02em; text-decoration: none; }'
        + ' .swagger-ui .ih-brand img { width: 28px; height: 28px; display: block; }'
        + ' .swagger-ui .ih-back { margin-left: auto; color: #1d1a16; font-weight: 600;'
        + ' text-decoration: none; font-size: 14px; white-space: nowrap; }'
        + ' .swagger-ui .ih-back:hover { text-decoration: underline; }'
        + ' .swagger-ui .topbar .ih-brand, .swagger-ui .topbar .ih-back { color: #1d1a16; }'
        + ' .swagger-ui .info .title, .swagger-ui .info p, .swagger-ui .info li, .swagger-ui .opblock-tag { color: #1d1a16; }'
        + ' .swagger-ui .info a { color: #b97f14; }'
        + ' .swagger-ui .scheme-container { background: #ffffff; border: 1px solid #e3ded4; border-radius: 12px; box-shadow: none; }'
        + ' .swagger-ui .opblock { background: #ffffff; border-color: #e3ded4; border-radius: 12px; }'
        + ' .swagger-ui .opblock .opblock-summary { border-color: #e3ded4; }'
        + ' .swagger-ui input[type=text], .swagger-ui input[type=password], .swagger-ui input[type=search], .swagger-ui input[type=email], .swagger-ui select, .swagger-ui textarea { background: #ffffff; color: #1d1a16; border: 1px solid #e3ded4; border-radius: 12px; }'
        + ' .swagger-ui .btn { border-radius: 12px; font-family: inherit; }'
        + ' .swagger-ui .btn.execute { background: #e3a93c; border-color: #e3a93c; color: #121110; }'
        + ' .swagger-ui .btn.authorize { color: #b97f14; border-color: #b97f14; }'
        + ' .swagger-ui .btn.authorize svg { fill: #b97f14; }'
        + ' .swagger-ui :focus-visible { outline: 2px solid #e3a93c; outline-offset: 3px; }'
        + ' .swagger-ui .model-box, .swagger-ui .model { background: #fbf9f4; }'
        + ' .swagger-ui table thead tr th, .swagger-ui table thead tr td { border-color: #e3ded4; }'
        + ' .swagger-ui .response-col_status { color: #1d1a16; }'
        // Account presence on the docs pages (arm122, audit round
        // 4 P4): the same header account element the rest of the
        // site carries since arm120, restyled for the docs topbar
        // (paper since arm126). The slot keeps the site's
        // placeholder discipline: a fixed-height slot with a
        // neutral pill until the session probe resolves, so
        // nothing shifts when the real control lands. header.js
        // fills it; the rules below style the markup header.js
        // emits.
        + ' .swagger-ui .topbar-wrapper .header-account { display: inline-flex; align-items: center; margin-left: 16px; min-height: 40px; }'
        + ' .swagger-ui .header-account-ph { display: block; width: 84px; height: 28px; border-radius: 999px; background: #e3ded4; }'
        + ' .swagger-ui .header-account > a { color: #1d1a16; font-weight: 600; text-decoration: none; font-size: 14px; white-space: nowrap; }'
        + ' .swagger-ui .header-account > a:hover { text-decoration: underline; }'
        + ' .swagger-ui .account-menu-wrap { position: relative; display: inline-block; }'
        + ' .swagger-ui .account-chip { display: inline-flex; align-items: center; gap: 8px; max-width: 230px; background: #ffffff; border: 1px solid #e3ded4; border-radius: 999px; padding: 4px 12px 4px 5px; font-weight: 650; color: #1d1a16; cursor: pointer; font-size: 14px; }'
        + ' .swagger-ui .account-avatar { width: 28px; height: 28px; border-radius: 50%; flex: none; background: #e3a93c; color: #121110; display: grid; place-items: center; font-size: 11px; font-weight: 800; }'
        + ' .swagger-ui .account-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }'
        + ' .swagger-ui .account-menu { display: none; position: absolute; top: calc(100% + 6px); right: 0; z-index: 60; min-width: 200px; padding: 8px; background: #ffffff; border: 1px solid #e3ded4; border-radius: 12px; box-shadow: 0 12px 40px rgba(29, 26, 22, 0.12); text-align: left; }'
        + ' .swagger-ui .account-menu.open { display: grid; }'
        + ' .swagger-ui .account-menu a { display: block; padding: 8px 10px; border-radius: 8px; color: #1d1a16; font-weight: 600; text-decoration: none; font-size: 14px; }'
        + ' .swagger-ui .account-menu a:hover { background: #fbf9f4; }'
        + ' .swagger-ui .account-menu-head { display: block; padding: 6px 10px 9px; border-bottom: 1px solid #e3ded4; margin-bottom: 6px; color: #1d1a16; font-size: 14px; }'
        + ' .swagger-ui .account-menu-head .nm { font-weight: 700; overflow-wrap: anywhere; }'
        + ' .swagger-ui .account-menu-head .em { color: #6f6a61; font-size: 12px; overflow-wrap: anywhere; }',
    customJsStr: '(function () {'
        + ' function addChrome() {'
        + '   var wrapper = document.querySelector(".swagger-ui .topbar-wrapper");'
        + '   if (!wrapper) { setTimeout(addChrome, 300); return; }'
        + '   if (!document.querySelector(".ih-brand")) {'
        + '     var brand = document.createElement("a");'
        + '     brand.className = "ih-brand";'
        + '     brand.href = "/";'
        + '     var bimg = document.createElement("img");'
        + '     bimg.src = "/icon.svg";'
        + '     bimg.alt = "";'
        + '     bimg.setAttribute("aria-hidden", "true");'
        + '     brand.appendChild(bimg);'
        + '     brand.appendChild(document.createTextNode("IntroHater API"));'
        + '     wrapper.insertBefore(brand, wrapper.firstChild);'
        + '     if (!document.querySelector("link[href*=\\"fonts.css\\"]")) {'
        + '       var fl = document.createElement("link");'
        + '       fl.rel = "stylesheet";'
        + '       fl.href = "/fonts/fonts.css";'
        + '       document.head.appendChild(fl);'
        + '     }'
        + '   }'
        + '   if (!document.querySelector(".ih-back")) {'
        + '     var a = document.createElement("a");'
        + '     a.className = "ih-back";'
        + '     a.href = "/";'
        + '     a.textContent = "\\u2190 Back to IntroHater";'
        + '     wrapper.appendChild(a);'
        + '   }'
        + '   if (!document.querySelector("meta[name=\\"description\\"]")) {'
        + '     var m = document.createElement("meta");'
        + '     m.name = "description";'
        + '     m.content = "The IntroHater API reference: look up intro, recap, and credit skip segments for TV episodes, and submit new timings.";'
        + '     document.head.appendChild(m);'
        + '   }'
        // The account slot (arm122, P4): the same #headerAccount
        // element SiteHeader renders on the main site, placeholder
        // pill included, then the site's own header.js to fill it.
        + '   if (!document.getElementById("headerAccount")) {'
        + '     var slot = document.createElement("span");'
        + '     slot.className = "header-account";'
        + '     slot.id = "headerAccount";'
        + '     var ph = document.createElement("span");'
        + '     ph.className = "header-account-ph";'
        + '     ph.setAttribute("aria-hidden", "true");'
        + '     slot.appendChild(ph);'
        + '     wrapper.appendChild(slot);'
        + '     var hs = document.createElement("script");'
        + '     hs.src = "/js/header.js";'
        + '     document.body.appendChild(hs);'
        + '   }'
        + ' }'
        + ' if (document.readyState === "loading") { document.addEventListener("DOMContentLoaded", addChrome); } else { addChrome(); }'
        + '})();'
}));

// Public brand and share images are fetched cross-origin by design:
// social scrapers (LinkedIn etc.) fetch /og.png, and the Auth0 hosted
// login page embeds /logo.png (browsers likewise request
// /favicon.ico) from another origin. Helmet's default
// Cross-Origin-Resource-Policy: same-origin makes those pipelines
// refuse the files, so exempt exactly these public assets. API and
// page HTML responses keep the helmet default.
const CROSS_ORIGIN_ASSET_PATHS = new Set(['/og.png', '/logo.png', '/favicon.ico']);
app.use((req, res, next) => {
    if (CROSS_ORIGIN_ASSET_PATHS.has(req.path)) {
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    }
    next();
});

const distDir = path.join(__dirname, 'dist');
const docsDir = path.join(__dirname, 'docs');
// Extensionless page URLs (/catalog) 301 to the built page
// (/catalog.html). Mounted before static serving and every router;
// see src/middleware/pageRedirects.js for the guard list.
const { createPageRedirects } = require('./src/middleware/pageRedirects');
app.use(createPageRedirects(distDir));

// Universal show pages (arm110): /show/<id> serves the one built
// show page for any IMDb, TMDB, or TVDB show ID. The route owns
// the identity decisions the static shell cannot make: a
// provider ID that resolves (arm109 map, or the show universe)
// to a show with a stronger canonical ID 301s to it, a known
// show serves the shell, and an ID no source knows answers the
// branded 404. Mounted before static serving; the two-segment
// path can never collide with the single-segment page redirects.
const showPageService = require('./src/services/show-page');
const ogCardService = require('./src/services/og-card');

// Per-show share cards (arm128, design audit 4.8, roadmap item
// 9): /og/show/<id>.png draws the show's own card (poster,
// coverage, skip count, the unified mark) through the og-card
// service. An ID no source knows, or any failure in the draw,
// answers with a redirect to the site-wide card, so a shared
// link's image never 404s.
app.get('/og/show/:id.png', async (req, res) => {
    try {
        const identity = await showPageService.resolveShowIdentity(req.params.id);
        if (identity.status !== 'ok') {
            return res.redirect(302, '/og.png');
        }
        const png = await ogCardService.getShowCard(identity);
        if (!png) return res.redirect(302, '/og.png');
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Cache-Control', 'public, max-age=3600');
        return res.send(png);
    } catch (e) {
        log.warn({ err: e.message, id: req.params.id }, 'OG card route failed');
        return res.redirect(302, '/og.png');
    }
});

// The show shell ships the site-wide og tags; a known show's
// page answers with its own card, title, and description
// substituted into the shell instead (arm128), so a shared show
// link previews the show itself. The shell is read once and
// cached; the substitutions are exact-string replacements on
// the built file's known lines, and any failure falls back to
// serving the shell untouched.
let showShellCache = null;
function showShellFor(identity, description) {
    try {
        if (!showShellCache) {
            showShellCache = fs.readFileSync(path.join(distDir, 'show.html'), 'utf8');
        }
        const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        let html = showShellCache;
        html = html.split('https://introhater.com/og.png').join(`https://introhater.com/og/show/${identity.canonicalId}.png`);
        html = html.split('Show · IntroHater').join(`${esc(identity.title || 'Show')} · IntroHater`);
        html = html.split('Every show IntroHater knows about has a page: the skip times we carry, what is still missing, and the work queue for the rest.').join(esc(description));
        return html;
    } catch (e) {
        return null;
    }
}

app.get('/show/:id', async (req, res) => {
    try {
        const identity = await showPageService.resolveShowIdentity(req.params.id);
        if (identity.status !== 'ok') {
            return res.status(404).sendFile(path.join(distDir, '404.html'));
        }
        if (identity.canonicalId !== String(req.params.id).trim().toLowerCase()) {
            return res.redirect(301, `/show/${identity.canonicalId}`);
        }
        let html = null;
        try {
            const skipService = require('./src/services/skip-service');
            const coverage = identity.imdbId ? await skipService.getShowCoverageFull(identity.imdbId) : null;
            html = showShellFor(identity, ogCardService.describeShow(identity, coverage));
        } catch (e) {
            html = null;
        }
        if (html) {
            res.setHeader('Cache-Control', 'public, max-age=0');
            return res.send(html);
        }
        return res.sendFile(path.join(distDir, 'show.html'));
    } catch (e) {
        log.warn({ err: e.message, id: req.params.id }, 'Show page route failed');
        return res.status(404).sendFile(path.join(distDir, '404.html'));
    }
});

// The sitemap is generated in process (services/sitemap): the
// static pages plus one /show/<id> URL per carried show. The
// route is mounted before static serving so it wins over the
// old hand-kept file, which no longer ships.
const sitemapService = require('./src/services/sitemap');
app.get('/sitemap.xml', async (req, res) => {
    const xml = await sitemapService.getSitemap();
    res.setHeader('Content-Type', 'application/xml');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.send(xml);
});

if (fs.existsSync(distDir)) {
    app.use(express.static(distDir, {
        setHeaders: (res, filePath) => {
            // Page scripts and styles change with deploys; keep their
            // browser cache short so UI fixes reach people in about a
            // minute instead of sitting behind a multi-hour cache.
            if (/\.(js|css)$/.test(filePath)) {
                res.setHeader('Cache-Control', 'public, max-age=60, must-revalidate');
            }
        }
    }));
}
// Remaining public files that are not part of the Astro build:
// Kodi repository indexes, plugin zips, player downloads, repo JSON.
app.use(express.static(docsDir, { index: ['index.html'] }));





app.use('/api/v1', clientEventsRoutes);
app.use('/api/v1', v1Routes);

// Arch plan item 5: defense-in-depth limit on the OIDC session-gated
// API-key console (key creation is a credential-minting surface).
const keysLimiter = rateLimit({
    windowMs: SECURITY.RATE_LIMITS.KEYS.WINDOW_MS,
    max: SECURITY.RATE_LIMITS.KEYS.MAX_REQUESTS,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many requests, please try again later." }
});
app.use('/api/keys', keysLimiter, apiKeyRoutes);

// Auth diagnostics
app.get('/api/auth/status', (req, res) => {
    res.json({
        configured: oidcStatus.configured,
        discovery: { status: oidcStatus.discovery.status },
        config: oidcStatus.config
    });
});

app.use('/api', installTokenRoutes);

app.use('/api', apiRoutes);


// Arch plan item 5: the HLS/addon routers are mounted at '/', OUTSIDE
// the /api/ global limiter, and manifest generation does per-request
// ffprobe/upstream work — previously with no limit at all. This per-IP
// limiter covers only the work-doing playback paths (HLS manifest
// generation, /play, Stremio stream lists and addon manifests). It is
// sized far above real viewing — a VOD session fetches a manifest per
// rendition once, plus occasional reloads — while still capping
// scripted abuse; see docs/RATE-LIMITS.md for the full reasoning.
// Media bytes never transit this server (byte-range playlists point
// at the debrid file directly), so there is no segment hot path to
// exempt; the cheap /hls/interstitial/* and /sub/status routes are
// deliberately not matched.
const playbackLimiter = rateLimit({
    windowMs: SECURITY.RATE_LIMITS.PLAYBACK.WINDOW_MS,
    max: parseInt(process.env.PLAYBACK_RATE_LIMIT_MAX, 10) || SECURITY.RATE_LIMITS.PLAYBACK.MAX_REQUESTS,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many requests, please try again later." }
});
const PLAYBACK_PATHS = [
    /^\/hls\/manifest\.m3u8$/,
    /^\/[^/]+\/hls\/manifest\.m3u8$/,
    /^\/play$/,
    // Only the per-config addon manifest is matched: the bare
    // /manifest.json is the site's PWA manifest, served as a static
    // file before these routers ever see it (cheap, no limit needed).
    /^\/[^/]+\/manifest\.json$/,
    /^\/stream\//,
    /^\/[^/]+\/stream\//
];
app.use((req, res, next) => {
    return PLAYBACK_PATHS.some((re) => re.test(req.path)) ? playbackLimiter(req, res, next) : next();
});

app.use('/', hlsRoutes);

app.use('/', addonRoutes);




app.get('/api/me', (req, res) => {
    if (req.oidc && req.oidc.isAuthenticated()) {
        res.json(req.oidc.user);
    } else {
        res.status(401).json({ error: 'Not authenticated' });
    }
});

app.get('/me', (req, res) => res.json(req.oidc ? (req.oidc.user || null) : null));


app.get('/ping', (req, res) => res.send('pong'));


const { errorHandler, setupGlobalErrorHandlers } = require('./src/middleware/errorHandler');
setupGlobalErrorHandlers();
app.use(errorHandler);


app.use((req, res) => {
    // API callers keep the JSON error; browsers get the branded 404 page.
    if (req.path.startsWith('/api/') || req.path === '/api') {
        return res.status(404).json({ success: false, error: "Route not found", path: req.path });
    }
    const notFound = fs.existsSync(path.join(__dirname, 'dist', '404.html'))
        ? path.join(__dirname, 'dist', '404.html')
        : path.join(__dirname, 'docs', '404.html');
    res.status(404).sendFile(notFound);
});




const mongoService = require('./src/services/mongodb');

function gracefulShutdown(signal, server) {
    log.info({ signal }, 'Received shutdown signal. Shutting down gracefully...');


    wsTicker.close();

    server.close(async () => {
        log.info('HTTP server closed');

        try {
            await mongoService.close();
            log.info('MongoDB connection closed');
        } catch (e) {
            log.error({ err: e.message }, 'Error closing MongoDB');
        }

        log.info('Goodbye!');
        process.exit(0);
    });


    setTimeout(() => {
        log.error('Force shutdown after timeout');
        process.exit(1);
    }, 10000);
}

if (require.main === module) {

    validateEnv();


    try {
        require('./src/services/harvest-guard').seed();
    } catch (e) { log.error({ err: e }, 'Failed to seed harvest guard'); }

    try {
        indexerService.start();
    } catch (e) { log.error({ err: e }, 'Failed to start indexer'); }

    const server = app.listen(PORT, () => {
        log.info({ port: PORT, publicUrl: PUBLIC_URL }, 'IntroHater running');
        // Boot-time prewarm of the top shows' read paths
        // (services/prewarm): fire-and-forget from inside the
        // listen callback, so the server is already accepting
        // requests and startup is never delayed by it.
        // PREWARM=off disables it.
        if (process.env.PREWARM !== 'off') {
            prewarmService.prewarmTopShows().catch(() => { });
        }
    });


    wsTicker.init(server);


    process.on('SIGTERM', () => gracefulShutdown('SIGTERM', server));
    process.on('SIGINT', () => gracefulShutdown('SIGINT', server));
}

module.exports = app;
