

const express = require('express');
const router = express.Router();
const axios = require('axios');
const { resolveAndCheck, fetchFollowingSafeRedirects } = require('../utils/ssrf');

const skipService = require('../services/skip-service');
const animeIdMap = require('../services/anime-id-map');
const externalIdMap = require('../services/external-id-map');
const catalogService = require('../services/catalog');
const log = require('../utils/logger').api;
const scraperHealth = require('../services/scraper-health');
const swaggerSpec = require('../config/swagger-config');
const { searchWithProvider, fetchMetadataFromProvider } = require('../utils/data-provider');
const { verifyDebridKey, getProvider } = require('../middleware/debridAuth');
const { sendJsonWithETag } = require('../utils/http-cache');
const { isValidReadId } = require('../utils/validate');
const eventsService = require('../services/events');

const statsRoutes = require('./stats');
const moderationRoutes = require('./moderation');
const submissionsRoutes = require('./submissions');

const rateLimit = require('express-rate-limit');
const { createRateLimiter } = require('../middleware/apiAuth');
const { SECURITY } = require('../config/constants');

// Arch plan item 5: /validate-config fans out to live upstream checks
// (debrid account lookup, scraper health) on every call and previously
// sat only under the global 5000/hr limit. It is a human-driven
// configure-wizard step, so the SUBMIT-sized limit fits it.
const validateConfigLimiter = rateLimit({
    windowMs: SECURITY.RATE_LIMITS.SUBMIT.WINDOW_MS,
    max: parseInt(process.env.VALIDATE_CONFIG_RATE_LIMIT_MAX, 10) || SECURITY.RATE_LIMITS.SUBMIT.MAX_REQUESTS,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later.' }
});

// Loop 9: /api/search fans out to the external metadata provider on
// every call (~0.6s on-box) and burns the provider's daily quota —
// previously bounded only by the global 5000/window limiter. Repeat
// queries are now served from a short in-memory cache, and the route
// gets its own per-identity limiter sized for human search-as-you-type
// (the contribute page debounces at 3+ chars) while capping how fast
// any one client can burn distinct-query provider calls.
const searchLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: parseInt(process.env.SEARCH_RATE_LIMIT_MAX, 10) || 120,
    message: { error: 'Too many requests, please try again later.' }
});

const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const SEARCH_CACHE_MAX = 5000;
const searchCache = new Map();

function searchCacheGet(key) {
    const entry = searchCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.at > SEARCH_CACHE_TTL_MS) {
        searchCache.delete(key);
        return null;
    }
    return entry.body;
}

function searchCacheSet(key, body) {
    if (searchCache.size >= SEARCH_CACHE_MAX) {
        searchCache.delete(searchCache.keys().next().value);
    }
    searchCache.set(key, { body, at: Date.now() });
}

const net = require('net');

// Hosts that only exist inside the user's own network. The hosted addon
// fetches the scraper manifest from our server, so these addresses can
// never be reached from here (issue #19). Detected so the user gets the
// real reason instead of a generic failure.
function isPrivateOrLoopbackHost(hostname) {
    if (!hostname) return false;
    const host = String(hostname).toLowerCase();
    if (host === 'localhost' || host.endsWith('.local')) return true;
    if (!net.isIP(host)) return false;
    if (host.startsWith('10.') || host.startsWith('192.168.') ||
        host.startsWith('127.') || host.startsWith('169.254.')) return true;
    const m172 = host.match(/^172\.(\d{1,3})\./);
    if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
    if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') ||
        host.startsWith('fe80')) return true;
    return false;
}

const TLS_ERROR_CODES = new Set([
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'ERR_TLS_CERT_ALTNAME_INVALID',
    'CERT_HAS_EXPIRED'
]);

// Turn a failed manifest fetch into a specific, plain-language reason.
// Before this, every failure class (unreachable host, home-network
// address, self-signed certificate, HTTP error) collapsed into one
// generic message and the user had no way to tell what was wrong.
function scraperFetchErrorMessage(err, rawUrl) {
    let hostname = '';
    try {
        hostname = new URL(rawUrl).hostname;
    } catch {
        hostname = '';
    }
    if (isPrivateOrLoopbackHost(hostname)) {
        return "That link uses an address inside your home network. Our server can't reach addresses inside your network, so it can't open that AIOstreams link or fetch streams from it. AIOstreams needs a link our server can open from the internet — a public address or a tunnel to your home server works.";
    }
    if (err && (TLS_ERROR_CODES.has(err.code) || /self[- ]signed|certificate/i.test(err.message || ''))) {
        return "That link uses a security certificate our server couldn't verify. That is common with self-signed certificates on home servers. AIOstreams needs a link with a regular, verifiable certificate — a tunnel service can provide one.";
    }
    if (err && err.response && err.response.status) {
        return `That link answered, but with an error (${err.response.status}) instead of the manifest. Open the full link in a browser — it should show plain JSON text — then try again.`;
    }
    return "We couldn't open that link. Check you copied the whole AIOstreams link (it ends with /manifest.json), then try again.";
}




router.get('/swagger.json', (req, res) => {
    res.json(swaggerSpec);
});

/**
 * @swagger
 * /api/status:
 *   get:
 *     summary: Dependency health status
 *     tags: [Public]
 *     responses:
 *       200:
 *         description: Health of upstream scrapers and the database
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 */
router.get('/status', (req, res) => {
    console.log(`[API] Health status request from ${req.ip}`);
    res.json(scraperHealth.getStatus());
});



router.use('/', statsRoutes);
router.use('/', moderationRoutes);
router.use('/', submissionsRoutes);




/**
 * @swagger
 * /api/validate-config:
 *   post:
 *     summary: Validate a debrid key and scraper manifest URL
 *     description: Used by the configure page before installing the addon. Each check is reported separately so the caller can show which part failed.
 *     tags: [Public]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               provider:
 *                 type: string
 *                 example: realdebrid
 *                 default: realdebrid
 *               debridKey:
 *                 type: string
 *               scraperUrl:
 *                 type: string
 *                 example: https://aiostreams.example.com/manifest.json
 *     responses:
 *       200:
 *         description: Per-check validation result (HTTP 200 even when a check fails)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 valid:
 *                   type: boolean
 *                 warnings:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       key: { type: string }
 *                       message: { type: string }
 *                 checks:
 *                   type: object
 *                   properties:
 *                     debrid:
 *                       type: object
 *                       properties:
 *                         ok: { type: boolean }
 *                         message: { type: string }
 *                     scraper:
 *                       type: object
 *                       properties:
 *                         ok: { type: boolean }
 *                         message: { type: string }
 */
router.post('/validate-config', validateConfigLimiter, async (req, res) => {
    const { provider = 'realdebrid', debridKey, scraperUrl } = req.body || {};

    const providerConfig = getProvider(provider);
    const providerName = providerConfig?.name || 'Debrid';

    // An empty scraper is a valid choice, not a failure: with no custom
    // scraper configured the addon falls back to its built-in stream
    // sources (Torrentio, Comet, MediaFusion). Only a scraper URL that
    // was actually entered gets live-checked below.
    const hasScraper = !!(scraperUrl && String(scraperUrl).trim());

    const checks = {
        debrid: { ok: false, message: `No API key entered — paste the key from your ${providerName} account.` },
        scraper: hasScraper
            ? { ok: false, message: 'No AIOstreams link entered — copy the manifest link from AIOstreams and paste it here.' }
            : { ok: true, message: 'Using built-in stream sources (Torrentio, Comet, MediaFusion)' }
    };

    const warnings = [];
    const addTorboxTranscodeWarning = () => {
        if (!warnings.some(w => w.key === 'torbox-transcode')) {
            warnings.push({
                key: 'torbox-transcode',
                message: "Heads up: videos TorBox converts for web playback will play fine, but without auto-skip — those converted files can't be cut. Videos TorBox serves as direct files skip normally."
            });
        }
    };
    if (String(provider).toLowerCase() === 'torbox') {
        addTorboxTranscodeWarning();
    }

    if (debridKey) {
        const valid = await verifyDebridKey(provider, debridKey);
        checks.debrid = valid
            ? { ok: true, message: `${providerName} key works.` }
            : { ok: false, message: `That key didn't work. Make sure you picked the right service, then copy the key again from your ${providerName} account page and paste it here.` };
    } else if (hasScraper) {
        // Scraper-only setup (e.g. AIOStreams with its own debrid inside):
        // the scraper is the stream source, so no IntroHater-side key is
        // required. The scraper check below still has to pass.
        checks.debrid = { ok: true, message: 'No debrid key — your AIOStreams link is the stream source, and it carries its own debrid.' };
    }

    if (hasScraper) {
        try {
            let url = String(scraperUrl).trim();
            // Users often paste the Stremio install link instead of the
            // manifest URL — it is the same address with a different scheme.
            if (url.startsWith('stremio://')) {
                url = 'https://' + url.slice('stremio://'.length);
            }
            if (!url.startsWith('http')) {
                checks.scraper = { ok: false, message: "That link doesn't look right — it should start with https:// and end with /manifest.json. Copy it again from AIOstreams." };
            } else {
                // Strip trailing slashes first: a pasted ".../manifest.json/"
                // used to become ".../manifest.json/manifest.json" and 404.
                url = url.replace(/\/+$/, '');
                if (!url.endsWith('/manifest.json')) {
                    url = url + '/manifest.json';
                }
                const allowPrivate = process.env.ALLOW_PRIVATE_MANIFEST_URLS === 'true';
                if (!allowPrivate && !(await resolveAndCheck(url))) {
                    checks.scraper = { ok: false, message: "That link points at a private or local address, so it can't be checked from here." };
                    eventsService.recordFromRequest({ type: 'configure', signal: 'validate-config', endpoint: '/api/validate-config', status: 200 }, req, '/api/validate-config');
                    res.json({ valid: false, checks, warnings });
                    return;
                }
                const { res: response } = await fetchFollowingSafeRedirects(axios, url, { method: 'GET', timeout: 8000, maxHops: 3, allowPrivate });
                let manifest = response.data;
                if (typeof manifest === 'string') {
                    try {
                        manifest = JSON.parse(manifest);
                    } catch {
                        manifest = null;
                    }
                }
                if (manifest && (manifest.id || manifest.name)) {
                    if (/torbox/i.test(manifest.name || '') || /torbox/i.test(manifest.id || '')) {
                        addTorboxTranscodeWarning();
                    }
                    checks.scraper = {
                        ok: true,
                        message: `Connected to ${manifest.name || manifest.id}. That's your stream source — ready.`
                    };
                } else {
                    checks.scraper = {
                        ok: false,
                        message: "That link opened, but it isn't a Stremio addon link. In AIOstreams, copy the link that ends with /manifest.json."
                    };
                }
            }
        } catch (err) {
            checks.scraper = {
                ok: false,
                message: scraperFetchErrorMessage(err, scraperUrl)
            };
        }
    }

    eventsService.recordFromRequest({ type: 'configure', signal: 'validate-config', endpoint: '/api/validate-config', status: 200 }, req, '/api/validate-config');
    res.json({
        valid: checks.debrid.ok && checks.scraper.ok,
        checks,
        warnings
    });
});


function catalogEntryToSearchItem(entry) {
    if (!entry || !entry.imdbId) return null;
    // Same derivation as the v1 serializers: a catalog entry with
    // episodes is a series even when its stored stamp says 'movie'
    // (first-touch stamping), and 'show' normalizes to 'series'.
    const hasEpisodes = entry.episodes && Object.keys(entry.episodes).length > 0;
    const type = hasEpisodes || entry.type === 'show' ? 'series' : entry.type || 'series';
    return {
        Title: entry.title,
        Year: entry.year,
        Type: type,
        Poster: entry.poster || 'N/A',
        imdbID: entry.imdbId,
        inCatalog: true
    };
}

// arm143 (audit C15): provider-leg hits used to merge verbatim, so
// a show the catalog carries in full could arrive with no inCatalog
// flag at all while a sibling hit carried inCatalog: true (the
// live-action One Piece read as not carried on this one surface).
// Stamp every provider hit with the catalog's own answer so this
// surface agrees with the rest: true when the catalog carries the
// show, false when it does not. A failed lookup leaves the hit
// unstamped, exactly as before.
async function stampCatalogMembership(items) {
    for (const item of items || []) {
        if (!item || typeof item.inCatalog === 'boolean') continue;
        const id = typeof item.imdbID === 'string' ? item.imdbID.toLowerCase() : '';
        if (!/^tt\d+$/.test(id)) continue;
        try {
            item.inCatalog = !!(await catalogService.getShowByImdbId(id));
        } catch { /* unstamped, as before */ }
    }
    return items;
}

function universeShowToSearchItem(identity) {
    if (!identity) return null;
    // A show the universe knows but the catalog does not carry yet
    // (arm122, audit round 4 M1): zero coverage, not in the
    // catalog, and carrying its canonical ID and show page so
    // every consumer can link to it. imdbID is the show's IMDb ID
    // when the universe knows one; a TMDB-only show has none, and
    // consumers that key on IMDb IDs already handle that (the
    // contribute flow says so on the row instead of offering a
    // form it cannot key).
    return {
        Title: identity.title,
        Year: identity.year ? String(identity.year) : '????',
        Type: 'series',
        Poster: 'N/A',
        imdbID: identity.imdbId || null,
        id: identity.canonicalId,
        url: `/show/${identity.canonicalId}`,
        inCatalog: false
    };
}

/**
 * @swagger
 * /api/search:
 *   get:
 *     summary: Search titles (IntroHater catalog + external provider)
 *     description: |
 *       Searches IntroHater's own catalog first, then the configured metadata provider (OMDB or TMDB), and merges the results.
 *       A raw IMDb ID (`tt` followed by digits) is resolved directly. A TMDB or TVDB ID (prefixed, or a bare number)
 *       also resolves a show the universe knows but the catalog does not carry yet; that result carries
 *       `inCatalog: false`, zero coverage, and the show's canonical `id` and show-page `url`.
 *       If the external provider is unconfigured or unreachable, catalog matches are still returned and the response carries a
 *       `providerError` field (`SEARCH_NOT_CONFIGURED` or `SEARCH_PROVIDER_ERROR`) — an empty `Search` array with no
 *       `providerError` means the title genuinely has no matches.
 *     tags: [Catalog]
 *     parameters:
 *       - in: query
 *         name: q
 *         required: true
 *         schema:
 *           type: string
 *         example: Breaking Bad
 *     responses:
 *       200:
 *         description: Merged search results
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 Search:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/SearchResult'
 *                 providerError:
 *                   type: string
 *                   example: SEARCH_PROVIDER_ERROR
 *             example:
 *               Search:
 *                 - Title: Breaking Bad
 *                   Year: '2008'
 *                   Type: series
 *                   Poster: https://image.tmdb.org/t/p/w500/poster.jpg
 *                   imdbID: tt0903747
 *                   inCatalog: true
 */
router.get('/search', searchLimiter, async (req, res) => {
    const { q } = req.query;
    if (typeof q !== 'string' || !q.trim()) return res.json({ Search: [] });

    const query = q.trim().slice(0, 200);

    // Loop 9: serve repeats from the in-memory cache — no local scan,
    // no provider call. The search event is still recorded so served
    // searches stay visible in analytics.
    const cacheKey = query.toLowerCase();
    const cached = searchCacheGet(cacheKey);
    if (cached) {
        eventsService.recordFromRequest({
            type: 'search',
            query,
            results: cached.Search.length,
            endpoint: '/api/search',
            status: 200
        }, req, '/api/search');
        return res.json(cached);
    }

    const isImdbId = /^tt\d+$/i.test(query);
    // Provider ID forms (arm116, audit D5): "tmdb:209867",
    // "tvdb:424536", or a bare number that is one of those IDs,
    // resolved through the arm109 external ID map (the same
    // identity rules as /api/v1/universe). The prefixed form is
    // purely an ID query; a bare number can still be a title,
    // so its normal legs below run as well.
    const isProviderForm = /^(tmdb|tvdb):\d{1,10}$/i.test(query);
    let providerIds = null;
    try {
        providerIds = await catalogService.resolveProviderQueryToImdbIds(query);
    } catch (error) {
        log.error({ err: error, q: query }, "Provider ID resolution failed");
    }
    const merged = [];
    const seen = new Set();
    const addItems = (items) => {
        for (const item of items) {
            if (!item) continue;
            const key = item.imdbID || item.Title;
            if (key && seen.has(key)) continue;
            if (key) seen.add(key);
            merged.push(item);
        }
    };

    // 1. IntroHater's own catalog first — a title already in the segment
    //    database must be findable even when external providers miss it
    //    (issue #23: /api/search never consulted the local catalog).
    try {
        if (providerIds && providerIds.length) {
            for (const id of providerIds) {
                addItems([catalogEntryToSearchItem(await catalogService.getShowByImdbId(id))]);
            }
        }
        if (!isProviderForm) {
            const local = isImdbId
                ? catalogEntryToSearchItem(await catalogService.getShowByImdbId(query.toLowerCase()))
                : catalogEntryToSearchItem(await catalogService.getShowByTitle(query));
            addItems([local]);
        }
    } catch (error) {
        log.error({ err: error, q: query }, "Local catalog search failed");
    }

    // 2. External provider. Failures are surfaced in the response
    //    (providerError) and the log instead of being silently converted
    //    into an empty result set. A provider-prefixed query has
    //    no provider leg: the metadata providers cannot search
    //    by TMDB/TVDB ID, so the resolved local hit is the answer.
    let providerError = null;
    try {
        if (isImdbId) {
            const meta = await fetchMetadataFromProvider(query.toLowerCase());
            if (meta) {
                addItems(await stampCatalogMembership([{ ...meta, Type: meta.Type || 'series', imdbID: query.toLowerCase() }]));
            }
        } else if (!isProviderForm) {
            const results = await searchWithProvider(query);
            addItems(await stampCatalogMembership(results.Search || []));
        }
    } catch (error) {
        providerError = error.code || 'SEARCH_PROVIDER_ERROR';
        log.error({ err: error, q: query }, "Provider search failed");
    }

    // Universe fallback (arm122, audit round 4 M1): a provider ID
    // query the catalog does not carry can still name a real show
    // the universe knows. Answer with the show at zero coverage,
    // linked to its canonical show page, instead of nothing.
    if (!merged.length && providerIds !== null) {
        try {
            const identity = await catalogService.resolveUniverseShowByProviderQuery(query);
            addItems([universeShowToSearchItem(identity)]);
        } catch (error) {
            log.error({ err: error, q: query }, "Universe search fallback failed");
        }
    }

    // One ranking on every search surface (arm122, audit round 4
    // P2): the same title ranking the catalog search applies, so a
    // franchise query puts the main series ahead of its specials
    // here too. ID queries are lookups, not rankings, and a query
    // the ID map resolved keeps its resolved hit in front.
    if (!isImdbId && !isProviderForm && !(providerIds && providerIds.length)) {
        const ranked = catalogService.rankByTitleQuery(merged, query, (item) => item.Title);
        merged.length = 0;
        merged.push(...ranked);
    }

    // Typo fallback (arm136): every leg above came back empty
    // and the query is not an ID in any form, so a misspelled
    // title still finds the catalog's closest matches. It runs
    // after the ranking on purpose: the fuzzy order is its own,
    // and the exact paths above keep their results and order
    // whenever they find anything at all.
    if (!merged.length && !isImdbId && !isProviderForm && !(providerIds && providerIds.length)) {
        try {
            const fuzzyDocs = await catalogService.fuzzySearchCatalogTitles(query, 10);
            addItems(fuzzyDocs.map(catalogEntryToSearchItem));
        } catch (error) {
            log.error({ err: error, q: query }, "Fuzzy catalog search failed");
        }
    }

    eventsService.recordFromRequest({
        type: 'search',
        query,
        results: merged.length,
        endpoint: '/api/search',
        status: 200
    }, req, '/api/search');
    const body = providerError ? { Search: merged, providerError } : { Search: merged };
    // Loop 9: only clean responses are cached — a provider error must
    // not pin an empty result set for the whole TTL.
    if (!providerError) searchCacheSet(cacheKey, body);
    res.json(body);
});


/**
 * @swagger
 * /api/catalog:
 *   get:
 *     summary: Browse the title catalog
 *     description: |
 *       Returns the catalog of titles that have skip segments. Default mode returns an object with a `media` map
 *       keyed by IMDb ID plus a `lastUpdated` timestamp. When DataTables parameters (`draw`, `start`, `length`)
 *       are supplied, the response follows the DataTables server-side protocol instead.
 *     tags: [Catalog]
 *     parameters:
 *       - in: query
 *         name: search[value]
 *         schema:
 *           type: string
 *         description: Optional title filter (DataTables protocol)
 *       - in: query
 *         name: start
 *         schema:
 *           type: integer
 *           default: 0
 *       - in: query
 *         name: length
 *         schema:
 *           type: integer
 *           default: 1000
 *     responses:
 *       200:
 *         description: Catalog payload
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 lastUpdated:
 *                   type: string
 *                   format: date-time
 *                 media:
 *                   type: object
 *                   additionalProperties:
 *                     $ref: '#/components/schemas/CatalogEntry'
 *       500:
 *         description: Catalog failed to load
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.get('/catalog', async (req, res) => {
    try {
        log.info({ query: req.query }, "Catalog Request Query");
        const draw = parseInt(req.query.draw) || 1;
        // Clamp pagination: an unbounded length let one request pull the
        // entire catalog collection (and negative starts skew the skip).
        const start = Math.max(0, parseInt(req.query.start) || 0);
        const length = Math.min(100, Math.max(1, parseInt(req.query.length) || 25));
        const search = req.query.search?.value || '';

        let sort = { title: 1 };
        const orderData = req.query.order;
        if (orderData) {
            let colIdx, dir;
            if (Array.isArray(orderData) && orderData[0]) {
                colIdx = parseInt(orderData[0].column);
                dir = orderData[0].dir === 'desc' ? -1 : 1;
            } else if (typeof orderData === 'object') {
                const firstOrder = orderData[0] || orderData;
                colIdx = parseInt(firstOrder.column);
                dir = firstOrder.dir === 'desc' ? -1 : 1;
            }

            if (colIdx !== undefined) {
                if (colIdx === 3) {
                    // "Most skipped this week" (arm127, design
                    // audit 4.3): ranked by reported skip events
                    // from the last 7 days; the catalog service
                    // resolves the marker into an in-memory order.
                    sort = { weeklySkips: dir };
                } else {
                    const colMap = ['title', 'year', 'totalSegments'];
                    const field = colMap[colIdx] || 'title';
                    sort = { [field]: dir };
                }
            }
        }

        const page = Math.floor(start / length) + 1;
        const catalog = await catalogService.getCatalogData(page, length, search, sort);

        if (req.query.draw) {
            const entries = Object.entries(catalog.media || {});
            const rows = entries.map(([id, item]) => [
                item.title,
                item.year,
                null,
                item.totalSegments,
                id
            ]);
            // Coverage per row (arm125, design audit roadmap item
            // 3): the catalog's grid cards and table rows draw a
            // coverage bar from the shared derivation's figures,
            // carried in the row's third slot (which used to ship
            // the raw episode map, projected out of the listing
            // query long ago and null ever since). Enrichment is
            // best-effort: any failure leaves the slot null and
            // the listing answers exactly as it did before.
            try {
                const imdbIds = entries.map(([id]) => id).filter((id) => /^tt\d+$/.test(id));
                if (imdbIds.length) {
                    const coverageById = await skipService.getCoverageForShows(imdbIds);
                    for (const row of rows) {
                        if (coverageById[row[4]]) row[2] = coverageById[row[4]];
                    }
                }
            } catch (e) {
                log.error({ err: e.message }, 'Catalog coverage enrichment failed');
            }
            return res.json({
                draw: draw,
                recordsTotal: catalog.total || 0,
                recordsFiltered: catalog.filteredTotal || 0,
                // True when the page carries the arm122 universe
                // fallback row: a real show with no indexed
                // episodes, which the listing's usual caption
                // ("shows with at least one indexed episode")
                // would misdescribe (arm125).
                universeRow: entries.some(([, item]) => item && item.universeOnly),
                data: rows
            });
        }

        // B-8: ETag/Last-Modified on the JSON catalog form (the DataTables
        // `draw` form above is a live query response and stays uncached).
        const lastModified = Object.values(catalog.media || {}).reduce((max, item) => {
            const t = item.lastUpdated ? new Date(item.lastUpdated) : null;
            return t && (!max || t > max) ? t : max;
        }, null);
        sendJsonWithETag(req, res, catalog, lastModified);
    } catch (e) {
        log.error({ err: e }, "Catalog Error");
        res.status(500).json({ error: "Failed to load catalog" });
    }
});


// Web-internal companion to /api/catalog (not part of the
// documented v1 public API): the anime entries the ID map holds
// for one show, so the catalog page can show its MyAnimeList and
// AniList IDs. Unmapped shows get an empty entries list and the
// page renders exactly as before.
router.get('/catalog/:imdbId/anime-ids', async (req, res) => {
    try {
        const entries = await animeIdMap.getEntriesForImdbId(req.params.imdbId);
        res.json({ imdbId: req.params.imdbId, entries });
    } catch (e) {
        log.error({ err: e }, "Catalog Anime IDs Error");
        res.status(500).json({ error: "Failed to load anime IDs" });
    }
});


/**
 * @swagger
 * /api/segments/{videoId}:
 *   get:
 *     summary: Get all skip segments for a video (integrator endpoint)
 *     description: |
 *       The primary integrator lookup. `videoId` is an IMDb episode ID in the form `tt<id>:<season>:<episode>`
 *       (e.g. `tt0903747:1:1`); a bare series/movie ID returns series-level segments. IDs are plain IMDb IDs,
 *       portable across players. No authentication required.
 *     tags: [Segments]
 *     parameters:
 *       - in: path
 *         name: videoId
 *         required: true
 *         schema:
 *           type: string
 *         example: tt0903747:1:1
 *     responses:
 *       200:
 *         description: Array of segments (empty when none are known)
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/Segment'
 *             example:
 *               - videoId: tt0903747:1:1
 *                 start: 0
 *                 end: 92.5
 *                 label: Intro
 *                 votes: 3
 *                 verified: false
 */
router.get('/segments/:videoId', async (req, res) => {
    if (!isValidReadId(req.params.videoId)) {
        return res.status(400).json({ error: "Invalid videoId" });
    }
    const startedAt = Date.now();
    // Anime IDs (mal: / anilist:) and provider IDs (tmdb: /
    // tvdb:) resolve to the IMDb ID they map to, exactly as on
    // the v1 read routes; anything else passes through unchanged.
    const afterAnime = await animeIdMap.resolveReadId(req.params.videoId);
    const lookupId = await externalIdMap.resolveReadId(afterAnime);
    const rawSegments = await skipService.getSegmentsWithFallback(lookupId, { withInfo: true }) || [];
    eventsService.recordFromRequest({
        type: 'lookup',
        videoId: req.params.videoId,
        endpoint: '/api/segments',
        hit: rawSegments.length > 0,
        // Internal only: sources of the segments served. The
        // response below strips source from every segment.
        sources: eventsService.sourcesForSegments(rawSegments),
        status: 200,
        responseTimeMs: Date.now() - startedAt
    }, req, '/api/segments');
    const list = rawSegments.map(({ source: _source, contributors: _contributors, ...rest }) => rest);
    // B-8: ETag/Last-Modified so integrators can poll cheaply (304s).
    const lastModified = (list || []).reduce((max, s) => {
        const t = s.createdAt ? new Date(s.createdAt) : null;
        return t && (!max || t > max) ? t : max;
    }, null);
    sendJsonWithETag(req, res, list, lastModified);
});

module.exports = router;
