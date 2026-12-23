const axios = require('axios');
const crypto = require('crypto');
const { searchTorBox } = require('./torbox-scraper');
const { buildTorrentioUrl, buildCometUrl, buildMediaFusionUrl } = require('../middleware/debridAuth');
const debridResolver = require('./debrid-resolver');

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const SCRAPER_TIMEOUT_MS = 10000;

// Short-TTL result cache + in-flight dedup. Aggregators (AIOStreams) and
// Stremio re-request the same episode repeatedly while browsing; without a
// cache every request re-runs the full upstream chain at browse time, and
// our response time becomes the sum of every upstream's latency. That made
// us the slow addon in the chain and got us cut off by aggregator timeouts
// (see ~/workspace/introhater-aiostreams/FINDINGS.md). Only non-empty
// results are cached, and only briefly, so coverage stays fresh.
const STREAM_CACHE_TTL_MS = 90 * 1000;
const STREAM_CACHE_MAX = 1500;
const streamCache = new Map(); // key -> { expires, streams }
const streamInflight = new Map(); // key -> Promise<streams>

function streamCacheKey(provider, debridKey, type, id, customUrl, proxyUrl) {
    const keyHash = crypto.createHash('sha256').update(String(debridKey || '')).digest('hex').slice(0, 12);
    return [provider, keyHash, type, id, customUrl || '', proxyUrl || ''].join('|');
}

function cacheGet(key) {
    const hit = streamCache.get(key);
    if (!hit) return null;
    if (hit.expires < Date.now()) {
        streamCache.delete(key);
        return null;
    }
    return hit.streams;
}

function cacheSet(key, streams) {
    if (streamCache.size >= STREAM_CACHE_MAX) {
        streamCache.delete(streamCache.keys().next().value);
    }
    streamCache.set(key, { expires: Date.now() + STREAM_CACHE_TTL_MS, streams });
}

async function resolveBestStream(provider, debridKey, type, id, priority, customUrl = null, proxyUrl = null, proxyPassword = null, options = {}) {
    // This function seems unused by the main addon flow (which uses getAllStreams), 
    // but we'll keep it for completeness and potential legacy/meta usage.
    // Simplifying to reuse getAllStreams logic if possible, or just a basic implementation.

    const streams = await getAllStreams(provider, debridKey, type, id, customUrl, proxyUrl, proxyPassword, options);
    // Logic to pick "best" stream? 
    // For now, let's just return the first one with a URL, or resolve the first one with an infoHash.

    if (!streams || streams.length === 0) return null;

    for (const stream of streams) {
        if (stream.url) return stream.url;
        if (stream.infoHash) {
            const resolved = await debridResolver.resolveInfoHash(provider, debridKey, stream.infoHash, options);
            if (resolved) return resolved;
        }
    }
    return null;
}

async function getAllStreamsUncached(provider, debridKey, type, id, customUrl = null, proxyUrl = null, proxyPassword = null, _options = {}) {
    const logPrefix = `[ScraperResolver]`;
    console.log(`${logPrefix} ========== GET ALL STREAMS ==========`);
    console.log(`${logPrefix} Provider: ${provider}, Type: ${type}, ID: ${id}`);
    if (proxyUrl) console.log(`${logPrefix} 🛡️ Proxy Enabled: ${proxyUrl}`);

    let allStreams = [];

    // 1. Custom scraper (e.g. the user's own AIOStreams). It already
    // aggregates the standard sources, so it runs first and alone; the
    // standard scrapers are the fallback if it fails or comes back empty
    // (previously a custom-scraper failure meant zero streams at all).
    let customScraper = null;
    if (customUrl) {
        let baseUrl = customUrl.trim();
        if (baseUrl.startsWith('stremio://')) baseUrl = baseUrl.replace('stremio://', 'https://');
        if (baseUrl.startsWith('http://') && (baseUrl.includes('torrentio') || baseUrl.includes('comet') || baseUrl.includes('mediafusion'))) {
            baseUrl = baseUrl.replace('http://', 'https://');
        }
        baseUrl = baseUrl.replace(/\/$/, '');
        if (baseUrl.endsWith('/manifest.json')) baseUrl = baseUrl.replace('/manifest.json', '');

        const customBuilder = () => `${baseUrl}/stream/${type}/${id}.json`;
        customScraper = { name: 'custom', builder: customBuilder };
    }

    // 2. Standard scrapers (primary sources without a custom scraper,
    // fallback when a custom scraper returns nothing)
    const builtinScrapers = [
        { name: 'torrentio', builder: buildTorrentioUrl },
        { name: 'comet', builder: buildCometUrl },
        { name: 'mediafusion', builder: buildMediaFusionUrl }
    ];

    // 3. TorBox Native Search
    if (provider === 'torbox') {
        console.log(`${logPrefix} ---- Searching TorBox Native ----`);
        try {
            const imdbId = id.split(':')[0];
            const tbResults = await searchTorBox(imdbId, debridKey);
            if (tbResults && tbResults.length > 0) {
                console.log(`${logPrefix} ✅ TorBox Native found ${tbResults.length} torrents`);
                // Convert to stream objects
                const tbStreams = tbResults.map(t => ({
                    name: '[TB] TorBox Native',
                    title: t.title || t.name,
                    infoHash: t.infoHash || t.hash,
                    behaviorHints: { bingeGroup: `torbox-${t.infoHash}` }
                }));
                allStreams.push(...tbStreams);
            }
        } catch (e) {
            console.error(`${logPrefix} TorBox Native Error: ${e.message}`);
        }
    }

    // Fetch one scraper; never throws, returns its streams (possibly none).
    async function fetchScraper(scraper) {
        let url = scraper.builder(provider, debridKey, type, id);
        // Proxy logic
        if (proxyUrl) {
            const cleanProxyUrl = proxyUrl.replace(/\/$/, '');
            const encodedDest = encodeURIComponent(url);
            let proxyReqUrl = `${cleanProxyUrl}/proxy/stream?d=${encodedDest}`;
            if (proxyPassword) proxyReqUrl += `&api_password=${encodeURIComponent(proxyPassword)}`;
            proxyReqUrl += `&h_user-agent=${encodeURIComponent(BROWSER_UA)}`;
            url = proxyReqUrl;
        }

        try {
            console.log(`${logPrefix} Fetching ${scraper.name}...`);
            const res = await axios.get(url, { timeout: SCRAPER_TIMEOUT_MS, headers: { 'User-Agent': BROWSER_UA } });
            if (res.data && res.data.streams) {
                console.log(`${logPrefix} ✅ ${scraper.name} returned ${res.data.streams.length} streams`);
                return res.data.streams;
            }
        } catch (e) {
            console.warn(`${logPrefix} ⚠️ ${scraper.name} failed: ${e.message}`);
        }
        return [];
    }

    // Run scrapers IN PARALLEL. This used to be a sequential loop, so the
    // response time was the sum of all upstreams (worst case 3 x 10s
    // timeouts) and any aggregator wrapping us timed us out.
    if (customScraper) {
        const customStreams = await fetchScraper(customScraper);
        allStreams.push(...customStreams);
        if (allStreams.length === 0) {
            console.log(`${logPrefix} 📡 Custom scraper returned nothing, falling back to standard scrapers`);
            const fallback = await Promise.all(builtinScrapers.map(fetchScraper));
            for (const batch of fallback) allStreams.push(...batch);
        }
    } else {
        const batches = await Promise.all(builtinScrapers.map(fetchScraper));
        for (const batch of batches) allStreams.push(...batch);
    }

    // Extract InfoHashes from URLs (Comet/Debrid) before filtering
    allStreams.forEach(s => {
        if (!s.infoHash && (s.url || s.externalUrl)) {
            const url = s.url || s.externalUrl;
            const match = url.match(/\/playback\/([a-fA-F0-9]{40})\//);
            if (match) {
                s.infoHash = match[1];
                // console.log(`${logPrefix} 🔍 Extracted InfoHash from URL: ${s.infoHash}`);
            }
        }
    });

    // Filter Streams
    const validStreams = allStreams.filter(s => {
        const title = (s.title || s.name || '').toLowerCase();
        const url = s.url || s.externalUrl;
        const infoHash = s.infoHash || s.infohash;

        if (title.includes('rate limit') || title.includes('exceed')) return false;
        if (title.includes('🚫') || title.includes('[no') || title.includes('error')) return false;
        if (!url && !infoHash) return false;

        return true;
    });

    console.log(`${logPrefix} Total valid streams: ${validStreams.length}`);
    return validStreams;
}

async function getAllStreams(provider, debridKey, type, id, customUrl = null, proxyUrl = null, proxyPassword = null, options = {}) {
    const key = streamCacheKey(provider, debridKey, type, id, customUrl, proxyUrl);
    const cached = cacheGet(key);
    if (cached) {
        console.log(`[ScraperResolver] ⚡ Cache hit for ${type} ${id} (${cached.length} streams)`);
        return cached;
    }
    const inflight = streamInflight.get(key);
    if (inflight) return inflight;

    const promise = getAllStreamsUncached(provider, debridKey, type, id, customUrl, proxyUrl, proxyPassword, options)
        .then(streams => {
            if (streams && streams.length > 0) cacheSet(key, streams);
            return streams;
        })
        .finally(() => streamInflight.delete(key));
    streamInflight.set(key, promise);
    return promise;
}

module.exports = { resolveBestStream, getAllStreams };
