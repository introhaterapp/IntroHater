

const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');

const skipService = require('../services/skip-service');
const eventsService = require('../services/events');
const {
    parseConfig,
    getProvider
} = require('../middleware/debridAuth');
const { detectClient, isProxyStreamUrl, buildHlsManifestUrl } = require('../utils/client-detection');
const installTokens = require('../services/install-tokens');

const { MANIFEST, SERVER } = require('../config/constants');

const manifest = {
    id: MANIFEST.ID,
    version: MANIFEST.VERSION,
    name: MANIFEST.NAME,
    description: MANIFEST.DESCRIPTION,
    resources: MANIFEST.resources,
    types: MANIFEST.types,
    idPrefixes: MANIFEST.idPrefixes,
    catalogs: [],
    behaviorHints: {
        configurable: true,
        configurationRequired: false
    }
};

// Phase 0 WS4: when merge containment keeps a recap and the intro as
// separate segments, Stremio playback still needs both skipped. The
// chain candidate is a Recap whose end touches the picked intro's
// start (±1s, the merge-touch tolerance) — it rides along as a second
// span in the manifest URL. Anything else stays single-span.
function findChainSegment(segments, skipSeg) {
    if (!segments || !skipSeg) return null;
    return segments.find(s =>
        s.label === 'Recap' &&
        s.videoId === skipSeg.videoId &&
        s.start < skipSeg.start &&
        s.end >= skipSeg.start - 1 &&
        s.end <= skipSeg.start + 1
    ) || null;
}

function buildStreamOutputs(s, skipSeg, clientInfo, finalBaseUrl, id, effectiveKey, effectiveProvider, chainSeg = null) {
    const streamUrl = s.url || s.externalUrl;
    let infoHash = s.infoHash || s.infohash;
    const streamName = s.name || 'IntroHater';
    const baseTitle = s.title || s.name || streamName;
    const description = s.description || '';
    const outputs = [];

    if (!streamUrl && !infoHash) return outputs;

    const hlsParams = {
        id,
        userKeyPrefix: effectiveKey.substring(0, 8),
        provider: effectiveProvider,
        rdKey: effectiveKey,
        client: clientInfo.client,
        preferMp4: clientInfo.needsConstrainedPlayer,
        skipStart: skipSeg?.start,
        skipEnd: skipSeg?.end,
        skip2Start: chainSeg?.start,
        skip2End: chainSeg?.end
    };

    if (skipSeg) {
        if (infoHash) {
            outputs.push({
                name: streamName,
                title: description
                    ? `${baseTitle} 🎯 Skip\n${description}`
                    : `${baseTitle} 🎯 Skip`,
                url: buildHlsManifestUrl(finalBaseUrl, { ...hlsParams, infoHash }),
                behaviorHints: { ...(s.behaviorHints || {}), notWebReady: clientInfo.needsConstrainedPlayer }
            });
        } else if (streamUrl) {
            if (!infoHash) {
                const cometHashMatch = streamUrl.match(/\/playback\/([a-fA-F0-9]{40})\//);
                if (cometHashMatch) infoHash = cometHashMatch[1];
            }

            if (infoHash) {
                outputs.push({
                    name: streamName,
                    title: description
                        ? `${baseTitle} 🎯 Skip\n${description}`
                        : `${baseTitle} 🎯 Skip`,
                    url: buildHlsManifestUrl(finalBaseUrl, {
                        ...hlsParams,
                        infoHash,
                        streamUrl
                    }) + (streamUrl ? `&fallback=${encodeURIComponent(streamUrl)}` : ''),
                    behaviorHints: { ...(s.behaviorHints || {}), notWebReady: clientInfo.needsConstrainedPlayer }
                });
            } else {
                outputs.push({
                    name: streamName,
                    title: description
                        ? `${baseTitle} 🎯 Skip\n${description}`
                        : `${baseTitle} 🎯 Skip`,
                    url: buildHlsManifestUrl(finalBaseUrl, { ...hlsParams, streamUrl }),
                    behaviorHints: { ...(s.behaviorHints || {}), notWebReady: clientInfo.needsConstrainedPlayer }
                });
            }
        }

        // Direct (no-skip) fallback for constrained players (TVs, web).
        // This used to live only inside the bare-URL branch above, so any
        // stream that arrived with an infoHash — the usual Comet/TorBox
        // shape — never got a Direct variant, and Fire Stick users saw no
        // playable fallback at all (issue #20).
        if (clientInfo.needsConstrainedPlayer) {
            const directTitle = description
                ? `${baseTitle} 📺 Direct (TV playback, no skip)\n${description}`
                : `${baseTitle} 📺 Direct (TV playback, no skip)`;
            if (streamUrl) {
                outputs.push({
                    name: streamName,
                    title: directTitle,
                    url: streamUrl,
                    behaviorHints: s.behaviorHints || {}
                });
            } else if (infoHash) {
                outputs.push({
                    name: streamName,
                    title: directTitle,
                    infoHash,
                    ...(s.fileIdx != null ? { fileIdx: s.fileIdx } : {}),
                    behaviorHints: s.behaviorHints || {}
                });
            }
        }
    } else {
        const isProxyStream = isProxyStreamUrl(streamUrl);

        if (isProxyStream) {
            outputs.push({
                name: streamName,
                title: description ? `${baseTitle}\n${description}` : baseTitle,
                url: streamUrl,
                behaviorHints: s.behaviorHints || {}
            });
        } else if (streamUrl) {
            outputs.push({
                name: streamName,
                title: description ? `${baseTitle}\n${description}` : baseTitle,
                url: buildHlsManifestUrl(finalBaseUrl, { ...hlsParams, streamUrl }),
                behaviorHints: s.behaviorHints || {}
            });
        } else if (infoHash) {
            outputs.push({
                name: streamName,
                title: description ? `${baseTitle}\n${description}` : baseTitle,
                url: buildHlsManifestUrl(finalBaseUrl, { ...hlsParams, infoHash }),
                behaviorHints: s.behaviorHints || {}
            });
        }
    }

    return outputs;
}

async function handleStreamRequest(type, id, config, baseUrl, userAgent = '', origin = '') {
    const requestId = Date.now().toString(36);
    const clientInfo = detectClient(userAgent, origin);

    const { provider, key: debridKey, providers, scraper: externalScraper, proxyUrl, proxyPassword } = parseConfig(config);
    const providerConfig = getProvider(provider);
    const providerName = providerConfig?.shortName || 'Debrid';
    const providerCount = providers ? Object.keys(providers).length : 1;

    if (!debridKey && !externalScraper) {
        console.error(`[Stream ${requestId}] ❌ No debrid key and no custom scraper provided`);
        return { streams: [] };
    }

    console.log(`[Stream ${requestId}] 📥 Request: ${type} ${id} (Client: ${clientInfo.client})`);
    console.log(`[Stream ${requestId}] 🔑 Primary: ${providerName}${providerCount > 1 ? ` (+${providerCount - 1} secondary)` : ''}`);
    if (externalScraper) console.log(`[Stream ${requestId}] 🌐 Using custom scraper: ${externalScraper.substring(0, 30)}...`);
    if (proxyUrl) console.log(`[Stream ${requestId}] 🛡️ Using proxy: ${proxyUrl}`);

    let skipSeg = null;
    let chainSeg = null;
    try {
        skipSeg = await skipService.getSkipSegment(id);
        if (skipSeg) {
            console.log(`[Stream ${requestId}] 🎯 Skip segment found: ${skipSeg.start}s - ${skipSeg.end}s (${skipSeg.end - skipSeg.start}s duration)`);
            // WS4: with MERGE_V2 on, a recap that used to be fused into
            // this intro is now a separate segment — chain it so both
            // are skipped in Stremio playback.
            if (process.env.MERGE_V2 === 'true') {
                try {
                    chainSeg = findChainSegment(await skipService.getSegments(id), skipSeg);
                    if (chainSeg) {
                        console.log(`[Stream ${requestId}] ⛓️ Chained recap found: ${chainSeg.start}s - ${chainSeg.end}s`);
                    }
                } catch (e) {
                    console.error(`[Stream ${requestId}] ⚠️ Chain lookup error: ${e.message}`);
                }
            }
        } else {
            console.log(`[Stream ${requestId}] 🔍 No skip segment for this content`);
        }
    } catch (e) {
        console.error(`[Stream ${requestId}] ⚠️ Skip lookup error: ${e.message}`);
    }

    const finalBaseUrl = baseUrl.replace('http://', 'https://');
    const scraperResolver = require('../services/scraper-resolver');

    console.log(`[Stream ${requestId}] 🔄 Resolving streams at browse time...`);

    let allStreams;
    try {
        allStreams = await scraperResolver.getAllStreams(provider, debridKey, type, id, externalScraper, proxyUrl, proxyPassword);
    } catch (e) {
        console.error(`[Stream ${requestId}] ❌ Error in getAllStreams: ${e.message}`);
        return {
            streams: [{
                name: "IntroHater",
                title: "⚠️ Scraper Error",
                description: `Failed to fetch streams: ${e.message}`,
                url: `${finalBaseUrl}/error/scraper-failed`
            }]
        };
    }

    if (!allStreams || allStreams.length === 0) {
        console.log(`[Stream ${requestId}] ❌ No streams found from any scraper`);
        return {
            streams: [{
                name: "IntroHater",
                title: "⚠️ No streams found",
                description: externalScraper
                    ? "No streams returned. Verify your AIOStreams manifest URL and reinstall from the configure page."
                    : "Configure AIOstreams in the External Scraper field for reliable results.",
                url: `${finalBaseUrl}/error/no-streams`
            }]
        };
    }

    console.log(`[Stream ${requestId}] ✅ Found ${allStreams.length} streams from scraper`);

    let proxyStreamCount = 0;
    const streams = allStreams.flatMap(s => {
        const streamUrl = s.url || s.externalUrl;
        let infoHash = s.infoHash || s.infohash;

        if (!streamUrl && !infoHash) return [];

        let effectiveProvider = provider;
        let effectiveKey = debridKey;

        if (providers) {
            const streamName = s.name || 'IntroHater';
            const combinedText = `${streamName} ${s.title || ''}`;

            if ((combinedText.includes('[TB]') || combinedText.includes('[TB ') || combinedText.includes('TorBox')) && providers.torbox) {
                effectiveProvider = 'torbox';
                effectiveKey = providers.torbox;
            } else if ((combinedText.includes('[RD]') || combinedText.includes('[RD ') || combinedText.includes('Real-Debrid')) && providers.realdebrid) {
                effectiveProvider = 'realdebrid';
                effectiveKey = providers.realdebrid;
            } else if ((combinedText.includes('[PM]') || combinedText.includes('[PM ') || combinedText.includes('Premiumize')) && providers.premiumize) {
                effectiveProvider = 'premiumize';
                effectiveKey = providers.premiumize;
            } else if ((combinedText.includes('[AD]') || combinedText.includes('[AD ') || combinedText.includes('AllDebrid')) && providers.alldebrid) {
                effectiveProvider = 'alldebrid';
                effectiveKey = providers.alldebrid;
            }
        }

        const outputs = buildStreamOutputs(s, skipSeg, clientInfo, finalBaseUrl, id, effectiveKey, effectiveProvider, chainSeg);

        if (!skipSeg && streamUrl && isProxyStreamUrl(streamUrl)) {
            proxyStreamCount++;
        }

        return outputs;
    });

    if (proxyStreamCount > 0) {
        console.log(`[Stream ${requestId}] 🔄 ${proxyStreamCount} streams without skips passed through directly`);
    }

    console.log(`[Stream ${requestId}] 📊 Returning ${streams.length} stream(s), skip: ${skipSeg ? 'yes' : 'no'}`);
    return { streams };
};

function sitePage(name) {
    const built = path.join(__dirname, '../../dist', name);
    if (fs.existsSync(built)) return built;
    return path.join(__dirname, '../../docs', name);
}

router.get(['/configure', '/install', '/install.html'], (req, res) => {
    eventsService.recordFromRequest({
        type: 'configure',
        signal: 'configure-view',
        endpoint: '/configure',
        client: 'web',
        status: 200
    }, req, req.path);
    res.sendFile(sitePage('configure.html'));
});

// Stremio opens /:config/configure and /t/:token/configure from the
// addon manifest. Those URLs must land on the Stremio configurator,
// not the generic player hub.
router.get(['/:config/configure', '/t/:token/configure'], (req, res) => {
    eventsService.recordFromRequest({
        type: 'configure',
        signal: 'configure-view',
        endpoint: '/configure',
        client: 'stremio',
        status: 200
    }, req, req.path);
    res.sendFile(sitePage('stremio.html'));
});

router.get(['/:config/manifest.json', '/manifest.json'], (req, res) => {
    const config = req.params.config;
    const manifestClone = { ...manifest };

    if (config) {
        manifestClone.description += " (Configured)";
    }

    // A configured manifest fetch is the addon's install heartbeat:
    // Stremio fetches it when the addon is installed and on refresh.
    // The bare /manifest.json is the website's PWA manifest (served
    // statically before this router), so anything reaching here with
    // a config segment is a real addon install asking.
    if (config) {
        eventsService.recordFromRequest({
            type: 'configure',
            signal: 'manifest',
            endpoint: '/:config/manifest.json',
            client: 'stremio',
            status: 200
        }, req, req.path);
    }

    res.json(manifestClone);
});

// Opaque install tokens (Proposal 2): /t/<token>/ resolves the token to
// its stored config, then runs the exact same handlers as the legacy
// config-in-URL routes below. Legacy links keep working indefinitely.
async function resolveTokenConfig(token) {
    try {
        return await installTokens.resolveToken(token);
    } catch {
        return null;
    }
}

router.get('/t/:token/manifest.json', async (req, res) => {
    const configStr = await resolveTokenConfig(req.params.token);
    if (!configStr) {
        return res.status(404).json({ error: 'Install link not found or revoked' });
    }
    eventsService.recordFromRequest({
        type: 'configure',
        signal: 'manifest',
        endpoint: '/t/:token/manifest.json',
        client: 'stremio',
        status: 200,
        // The install token is the install's identity; hash it like
        // any other actor, never store the token itself.
        visitor: eventsService.visitorHashForActor('tok:' + req.params.token)
    }, req, req.path);
    const manifestClone = { ...manifest };
    manifestClone.description += " (Configured)";
    res.json(manifestClone);
});

router.get('/t/:token/stream/:type/:id.json', async (req, res) => {
    const configStr = await resolveTokenConfig(req.params.token);
    if (!configStr) {
        return res.json({ streams: [] });
    }
    return streamRouteHandler(req, res, configStr);
});

router.get(['/:config/stream/:type/:id.json', '/stream/:type/:id.json'], async (req, res) => {
    return streamRouteHandler(req, res, req.params.config);
});

async function streamRouteHandler(req, res, config) {
    res.header('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.header('Pragma', 'no-cache');
    res.header('Expires', '0');

    const { type, id } = req.params;

    const fullConfig = config || process.env.RPDB_KEY;

    if (!fullConfig) {
        return res.json({ streams: [{ title: "⚠️ Configuration Required. Please reinstall addon.", url: "" }] });
    }

    const cleanId = id.replace('.json', '');
    const baseUrl = SERVER.PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
    const userAgent = req.get('User-Agent') || '';
    const origin = req.get('Origin') || req.get('Referer') || '';

    const result = await handleStreamRequest(type, cleanId, fullConfig, baseUrl, userAgent, origin);

    const streamCount = result.streams?.length || 0;
    // Log stream names only: stream objects carry resolved URLs with
    // debrid credentials embedded, which must not land in the logs.
    const previewNames = (result.streams || []).slice(0, 3).map((st) => st.name || st.title || 'stream');
    console.log(`[Stream ${cleanId}] 📤 Sending ${streamCount} stream(s). First 3: ${previewNames.join(' | ')}`);

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    res.json(result);
}

module.exports = router;
// Exported for unit tests; not used by the router itself.
module.exports.buildStreamOutputs = buildStreamOutputs;
module.exports.findChainSegment = findChainSegment;
