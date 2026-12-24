/**
 * HLS Routes
 * Handles HLS proxy, voting, and subtitle endpoints
 */

const express = require('express');
const router = express.Router();
const axios = require('axios');

const { getByteOffset, getStreamDetails, getRefinedOffsets, getChapters, generateFragmentedManifest, generateSmartManifest, smartManifestCoversIntro, generateInterstitialManifest } = require('../services/hls-proxy');
const { getInterstitialAssetSegment, buildInterstitialAssetPlaylist } = require('../services/interstitial-asset');
const { isSafeUrl, resolveAndCheck, fetchFollowingSafeRedirects } = require('../utils/ssrf');
const skipService = require('../services/skip-service');
const durationObs = require('../services/duration-observations');
const { SERVER } = require('../config/constants');

// Self-referential URLs use the configured public base when set, so a
// spoofed or internal Host header cannot leak into served playlists.
function publicBase(req) {
    return SERVER.PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
}
const userService = require('../services/user-service');
const eventsService = require('../services/events');
const cacheService = require('../services/cache-service');
const debridResolver = require('../services/debrid-resolver');
const { detectClient } = require('../utils/client-detection');
const { detectContainer, canByteRangeSkipOnClient } = require('../utils/container-detection');
const { resolveToDirectUrl } = require('../utils/stream-resolver');

// ==================== Helpers ====================

// Helper: Format Seconds to VTT Time (HH:MM:SS.mmm)
function toVTTTime(seconds) {
    const date = new Date(0);
    date.setMilliseconds(seconds * 1000);
    return date.toISOString().substr(11, 12);
}

// SSRF Protection: Block internal/private IP ranges

/*
 * PLATFORM COMPATIBILITY NOTES
 * ============================
 * Intro skip uses HLS byte-range manifests (ffprobe + generateSmartManifest).
 * This is the ONLY skip mechanism that works in Stremio.
 *
 * MKV containers fail on TV/Web (ExoPlayer/HLS.js). MP4 may work on all clients.
 * Debrid m3u8 playlist patching does NOT skip — passthrough only.
 *
 * TV/mobile + MKV: direct redirect (no skip). Dual streams offered from addon.js.
 */

// ==================== Routes ====================

// VTT Subtitle Status
router.get('/sub/status/:videoId.vtt', async (req, res) => {
    const vid = req.params.videoId;
    const segments = await skipService.getSegments(vid) || [];

    let vtt = "WEBVTT\n\n";

    if (segments.length === 0) {
        vtt += `00:00:00.000 --> 00:00:05.000\nNo skip segments found.\n\n`;
    } else {
        segments.forEach(seg => {
            const start = toVTTTime(seg.start);
            const end = toVTTTime(seg.end);
            const label = String(seg.category || 'Intro').replace(/[\r\n]+/g, ' ').replace(/-->/g, '->');
            vtt += `${start} --> ${end}\n[${label}] ⏭️ Skipping...\n\n`;
        });
    }

    res.set('Content-Type', 'text/vtt');
    res.send(vtt);
});

router.get('/play', async (req, res) => {
    const streamUrl = req.query.url;
    const keyPrefix = req.query.key?.substring(0, 8) || 'PLAY';
    const logPrefix = `[Play ${keyPrefix}]`;

    if (!streamUrl) {
        return res.status(400).send('Missing url parameter');
    }

    if (!(await resolveAndCheck(streamUrl))) {
        return res.status(400).send('Invalid url parameter');
    }

    console.log(`${logPrefix} 📍 Resolving: ${streamUrl.substring(0, 60)}...`);

    // Skip resolution for proxy streaming URLs - they ARE the stream, not a redirect
    // Comet /playback/, StremThru, and MediaFusion all proxy streams through their servers
    const isProxyStream = streamUrl.includes('/playback/') ||
        streamUrl.toLowerCase().includes('stremthru') ||
        streamUrl.toLowerCase().includes('mediafusion');

    if (isProxyStream) {
        console.log(`${logPrefix} 🔄 Proxy stream detected - direct pass-through`);
        res.set('Access-Control-Allow-Origin', '*');
        return res.redirect(302, streamUrl);
    }

    try {
        const { res: resolveRes, finalUrl } = await fetchFollowingSafeRedirects(axios, streamUrl, {
            method: 'GET',
            maxHops: 5,
            timeout: 15000,
            headers: { 'User-Agent': 'Stremio/4.4', 'Range': 'bytes=0-0' },
            responseType: 'stream'
        });

        if (resolveRes.data && typeof resolveRes.data.destroy === 'function') resolveRes.data.destroy();

        console.log(`${logPrefix} ✅ Resolved to: ${finalUrl.substring(0, 60)}...`);
        res.set('Access-Control-Allow-Origin', '*');
        return res.redirect(302, finalUrl);
    } catch (e) {
        console.log(`${logPrefix} ❌ Resolution failed: ${e.message}`);
        res.set('Access-Control-Allow-Origin', '*');
        return res.redirect(302, streamUrl);
    }
});

// Interstitial asset (experiment, arch plan item 4): the tiny black/silent
// playlist + segment an EXT-X-DATERANGE interstitial points at. Static
// content; harmless whether or not any player ever requests it.
router.get('/hls/interstitial/asset.m3u8', (req, res) => {
    const segmentUrl = `${publicBase(req)}/hls/interstitial/segment.ts`;
    res.set('Content-Type', 'application/vnd.apple.mpegurl');
    res.set('Access-Control-Allow-Origin', '*');
    res.send(buildInterstitialAssetPlaylist(segmentUrl));
});

router.get('/hls/interstitial/segment.ts', (req, res) => {
    res.set('Content-Type', 'video/mp2t');
    res.set('Access-Control-Allow-Origin', '*');
    res.send(getInterstitialAssetSegment());
});

// HLS Media Playlist Endpoint
router.get(['/hls/manifest.m3u8', '/:config/hls/manifest.m3u8'], async (req, res) => {
    // Parse from query params (primary method)
    const { stream, infoHash, start: startStr, end: endStr, start2: start2Str, end2: end2Str, id: videoId, user: userId, client, s, h, preferMp4 } = req.query;

    // A manifest request through the playback pipeline is a playback
    // start the server can genuinely observe — record it as a play
    // event. When the URL carries a skip window (start/end), its
    // length is recorded as the segment duration; the segment's
    // label is not in the URL, so it is not guessed.
    if (videoId) {
        eventsService.recordFromRequest({
            type: 'play',
            videoId,
            durationSec: startStr !== undefined && endStr !== undefined ? parseFloat(endStr) - parseFloat(startStr) : undefined,
            endpoint: '/hls/manifest.m3u8',
            client: 'stremio',
            // The ?user= query param is caller-supplied and unverified;
            // it is never used for attribution (F6). Leaving visitor
            // unset lets the recorder derive it from the request.
            visitor: undefined
        }, req, '/hls/manifest.m3u8');
    }
    const provider = req.query.provider || 'realdebrid';
    const rdKey = req.query.rdKey;

    // Get custom scraper from hash (h=HASH) or legacy base64 (s=BASE64)
    let customScraper = null;
    if (h) {
        customScraper = cacheService.getScraperConfig(h);
        if (!customScraper) {
            console.log(`[HLS] ⚠️ Scraper config not found for hash: ${h}`);
        }
    } else if (s) {
        customScraper = Buffer.from(s, 'base64').toString('utf8');
    }

    const keyPrefix = rdKey ? rdKey.substring(0, 8) : 'NO-KEY';
    const logPrefix = `[HLS ${keyPrefix}]`;


    // Express already decodes query params, but let's verify exact state
    let streamUrl = stream || null;
    console.log(`${logPrefix} Raw stream param: ${stream}`);
    console.log(`${logPrefix} Processed streamUrl: ${streamUrl}`);

    // Stream URL should now be embedded from browse time
    // No more server-side scraper calls at play time!


    const clientInfo = detectClient(req.get('User-Agent') || '', req.get('Origin') || req.get('Referer') || '');
    const hasSkip = startStr && endStr && parseFloat(endStr) > parseFloat(startStr);
    const wantPreferMp4 = preferMp4 === 'true' || clientInfo.needsConstrainedPlayer;

    if (infoHash && !streamUrl) {
        console.log(`${logPrefix} 🔍 Resolving infoHash: ${infoHash} (preferMp4: ${wantPreferMp4})`);
        streamUrl = await debridResolver.resolveInfoHash(provider || 'realdebrid', rdKey, infoHash, {
            transcode: false,
            skipRequested: hasSkip,
            preferMp4: wantPreferMp4,
            videoId: videoId
        });
        if (!streamUrl) {
            const fallbackUrl = req.query.fallback;
            if (fallbackUrl) {
                console.log(`${logPrefix} ⚠️ infoHash resolve failed, using fallback URL`);
                streamUrl = fallbackUrl;
            } else {
                console.error(`${logPrefix} ❌ Failed to resolve infoHash, no fallback available`);
                return res.status(502).send("Failed to resolve infoHash via debrid");
            }
        }
    }

    // Debrid transcode m3u8 — cannot skip via playlist patch; passthrough for playback only
    if (streamUrl && streamUrl.includes('.m3u8')) {
        const fallbackUrl = req.query.fallback;
        if (fallbackUrl && !fallbackUrl.includes('.m3u8')) {
            console.log(`${logPrefix} ↪️ m3u8 from transcode, using fallback direct URL for HLS skip engine`);
            streamUrl = fallbackUrl;
        } else {
            console.log(`${logPrefix} ↪️ Debrid HLS playlist — passthrough (skip not supported on transcode m3u8)`);
            res.set('Access-Control-Allow-Origin', '*');
            return res.redirect(302, streamUrl);
        }
    }

    if (!streamUrl || !isSafeUrl(streamUrl)) {
        console.log(`${logPrefix} ❌ Invalid or unsafe stream URL`);
        return res.status(400).send("Invalid or unsafe stream URL");
    }

    // Resolve proxy URLs to direct debrid links before byte-range generation
    const resolvedDirect = await resolveToDirectUrl(streamUrl);
    if (resolvedDirect !== streamUrl) {
        console.log(`${logPrefix} 🔀 Proxy resolved to direct URL`);
        streamUrl = resolvedDirect;
    }

    console.log(`${logPrefix} 📥 Manifest request for ${videoId || 'unknown'}`);
    console.log(`${logPrefix} 📱 Client detected: ${clientInfo.client} (query client: ${client || 'unknown'})`);

    // Authenticated Telemetry. Attribution goes to the identity the
    // debrid provider itself returns for the presented key — never to
    // the ?user= query param, which any caller can set to someone
    // else's ID (F6). If the provider response carries no identity,
    // nothing is attributed.
    if (videoId && rdKey) {
        try {
            // Use provider-specific auth endpoint
            const authUrl = provider === 'torbox'
                ? 'https://api.torbox.app/v1/api/user/me'
                : provider === 'premiumize'
                    ? 'https://www.premiumize.me/api/account/info'
                    : provider === 'alldebrid'
                        ? 'https://api.alldebrid.com/v4/user'
                        : 'https://api.real-debrid.com/rest/1.0/user';

            const authHeader = provider === 'torbox'
                ? { 'Authorization': `Bearer ${rdKey}` }
                : provider === 'alldebrid'
                    ? { 'Authorization': `Bearer ${rdKey}` }
                    : { 'Authorization': `Bearer ${rdKey}` };

            const rdRes = await axios.get(authUrl, {
                headers: authHeader,
                timeout: 2000
            });

            const p = rdRes.data || {};
            const providerUser = p.username
                || (p.data && p.data.user && p.data.user.username)
                || p.customer_id
                || p.id
                || (p.data && p.data.id);
            const actorId = providerUser != null ? `rd:${providerUser}` : null;

            if (actorId && !cacheService.isWatchLogged(actorId, videoId)) {
                cacheService.logWatch(actorId, videoId);
                console.log(`${logPrefix} 📊 Play logged for ${videoId}`);

                userService.addWatchHistory(actorId, {
                    videoId: videoId,
                    skip: { start: parseFloat(startStr), end: parseFloat(endStr) }
                });

                userService.updateUserStats(actorId, {
                    votes: 1,
                    videoId: videoId
                });
            }
        } catch (e) {
            console.warn(`${logPrefix} ⚠️ Auth failed: ${e.message}`);
        }
    }

    try {
        const introStart = parseFloat(startStr) || 0;
        const introEnd = parseFloat(endStr) || 0;

        // Phase 0 WS4: a chained second span (a recap ending where the
        // intro begins) arrives as start2/end2 from the addon, and is
        // only honored while MERGE_V2 is on. Anything malformed or not
        // adjacent to the intro is ignored, and playback falls back to
        // the single-span behavior exactly as before.
        let chainStart = 0;
        let chainEnd = 0;
        if (process.env.MERGE_V2 === 'true' && start2Str && end2Str) {
            const cs = parseFloat(start2Str);
            const ce = parseFloat(end2Str);
            if (Number.isFinite(cs) && Number.isFinite(ce) && cs >= 0 && ce > cs
                && ce >= introStart - 1 && ce <= introStart + 1) {
                chainStart = cs;
                chainEnd = ce;
            }
        }
        const hasChain = chainEnd > 0;

        // HLS Skip Mode
        // When false: Generates HLS manifest that skips intro sections
        // When true: Direct redirect (no skipping)
        const bypassHls = false;

        if (bypassHls) {
            console.log(`${logPrefix} 🔀 BYPASS MODE: Resolving redirects on stream URL`);
            console.log(`${logPrefix} 📍 Original URL: ${streamUrl.substring(0, 80)}...`);

            try {
                // Follow redirects to get the actual CDN URL (Comet playback URLs redirect to RD)
                // Use GET with maxRedirects to follow the chain (HEAD returns 405 from Comet)
                const resolveRes = await axios.get(streamUrl, {
                    maxRedirects: 5, // Follow redirects
                    timeout: 15000,
                    headers: { 'User-Agent': 'Stremio/4.4', 'Range': 'bytes=0-0' }, // Range to minimize data
                    responseType: 'stream' // Stream to avoid downloading the whole file
                });

                // Get the final URL after redirects
                const finalUrl = resolveRes.request.res.responseUrl || resolveRes.config.url;
                if (finalUrl && finalUrl !== streamUrl) {
                    streamUrl = finalUrl;
                    console.log(`${logPrefix} 🔀 Resolved to: ${streamUrl.substring(0, 80)}...`);
                }

                // Close the stream immediately
                resolveRes.data.destroy();
            } catch (e) {
                console.log(`${logPrefix} ⚠️ Could not resolve redirects: ${e.message}`);
            }

            console.log(`${logPrefix} 📍 Final URL: ${streamUrl.substring(0, 80)}...`);
            res.set('Access-Control-Allow-Origin', '*');
            res.set('Access-Control-Expose-Headers', 'Location');
            return res.redirect(302, streamUrl);
        }



        const container = detectContainer(streamUrl);
        if (!canByteRangeSkipOnClient(container, clientInfo)) {
            console.log(`${logPrefix} 🛡️ ${container} on ${clientInfo.client} — direct redirect (no skip)`);
            res.set('Access-Control-Allow-Origin', '*');
            return res.redirect(302, streamUrl);
        }

        // Cache Key — includes the play-time detected client as well as the
        // browse-time hint: the two can disagree (HLS review §3.4/§3.6) and
        // variants must not collide across clients.
        // The interstitials experiment bypasses this cache in both
        // directions: flag requests must not receive the cached splice, and
        // the variant must never be cached under the splice's key.
        const wantInterstitials = req.query.interstitials === '1';
        const cacheKey = `${streamUrl}_${introStart}_${introEnd}_${client || 'desktop'}_${clientInfo.client}` + (hasChain ? `_chain${chainStart}_${chainEnd}` : '');
        if (!wantInterstitials && cacheService.hasManifest(cacheKey)) {
            console.log(`${logPrefix} 💾 Cache hit`);
            res.set('Content-Type', 'application/vnd.apple.mpegurl');
            return res.send(cacheService.getManifest(cacheKey));
        }

        console.log(`${logPrefix} 🎬 Generating manifest (skip: ${introStart}s - ${introEnd}s)`);

        // Resolve Redirects & Get Length
        const details = await getStreamDetails(streamUrl);
        if (details.finalUrl !== streamUrl) {
            console.log(`${logPrefix} 🔀 Redirect resolved`);
            streamUrl = details.finalUrl;
        }
        const totalLength = details.contentLength;
        const duration = details.duration;
        // Duration capture (Phase 0): the probe just derived the exact
        // duration of the file this viewer picked. Record it against
        // the episode (fire-and-forget; the highest-value source, it
        // needs no client change).
        if (duration && videoId) {
            durationObs.recordObservation(videoId, duration, 'stremio-probe');
        }
        console.log(`${logPrefix} 📏 Content-Length: ${totalLength ? (totalLength / 1024 / 1024).toFixed(0) + 'MB' : 'Unknown'}`);
        console.log(`${logPrefix} ⏱️ Duration: ${duration ? duration.toFixed(0) + 's' : 'Unknown'}`);

        // Check for Invalid/Error Streams
        const URL_LOWER = streamUrl.toLowerCase();
        if (URL_LOWER.includes('failed_opening')) {
            console.warn(`${logPrefix} ⚠️ Error stream detected, bypassing proxy`);
            return res.redirect(streamUrl);
        }

        const resolvedContainer = detectContainer(streamUrl);
        if (!canByteRangeSkipOnClient(resolvedContainer, clientInfo, details.faststart)) {
            // Includes the non-faststart MP4 case: moov at EOF means no
            // playlist shape can start playback on a strict player.
            const why = resolvedContainer === 'mp4' && details.faststart === false ? 'non-faststart MP4' : `Resolved ${resolvedContainer}`;
            console.log(`${logPrefix} 🛡️ ${why} on ${clientInfo.client} — direct redirect`);
            res.set('Access-Control-Allow-Origin', '*');
            return res.redirect(302, streamUrl);
        }

        // EXPERIMENT (arch plan item 4): HLS Interstitials variant. Only
        // reachable with the explicit ?interstitials=1 flag and a known
        // skip range on an HLS-playable primary (MKV excluded — its
        // players can't consume the wrapper at all). The primary keeps
        // the intro; a supporting player performs the skip itself via
        // X-RESUME-OFFSET, and everyone else just plays the intro.
        // Without the flag, or without a skip range, this branch is a
        // no-op and the splice path below runs exactly as before.
        if (wantInterstitials && introEnd > introStart && resolvedContainer !== 'mkv') {
            const assetUrl = `${publicBase(req)}/hls/interstitial/asset.m3u8`;
            const skipSpans = hasChain
                ? [{ start: chainStart, end: chainEnd }, { start: introStart, end: introEnd }].sort((a, b) => a.start - b.start)
                : [{ start: introStart, end: introEnd }];
            const variant = generateInterstitialManifest(streamUrl, duration, totalLength, skipSpans, assetUrl);
            console.log(`${logPrefix} 🧪 Interstitials variant served (skip ${introStart}s-${introEnd}s)`);
            res.set('Content-Type', 'application/vnd.apple.mpegurl');
            res.set('Access-Control-Allow-Origin', '*');
            return res.send(variant);
        }

        let manifest = "";
        let isSuccess = false;

        // Optimized strategy for Android/Android TV: Use Spliced (Smart) Manifest
        // Desktop is generally robust enough for fragmented.
        // HLS fix: detectClient() returns 'android-tv', never 'google-tv' —
        // the old check (`client === 'google-tv'`) could never match, so
        // Android TV silently always got the fragmented manifest. Accept the
        // legacy 'google-tv' hint for old links, and fall back to the
        // play-time detected client when no browse-time hint was baked in.
        const effectiveClient = client || clientInfo.client;
        const useSmartManifest = effectiveClient === 'android' || effectiveClient === 'android-tv' || effectiveClient === 'google-tv';

        // Try Chapter Discovery if no skip segments provided
        if ((!introStart || introStart === 0) && (!introEnd || introEnd === 0)) {
            console.log(`${logPrefix} 🔍 No skip segments, checking chapters...`);
            const chapters = await getChapters(streamUrl);
            const skipChapter = chapters.find(c => {
                const t = c.title.toLowerCase();
                return t.includes('intro') || t.includes('opening') || t === 'op';
            });

            if (skipChapter) {
                console.log(`${logPrefix} 📖 Found chapter: "${skipChapter.title}" (${skipChapter.startTime}s - ${skipChapter.endTime}s)`);

                const cStart = skipChapter.startTime;
                const cEnd = skipChapter.endTime;

                if (videoId && userId) {
                    console.log(`${logPrefix} 💾 Backfilling chapter data`);
                    skipService.addSkipSegment(videoId, cStart, cEnd, "Intro", "chapter-bot", false, { origin: 'chapter' })
                        .catch(e => console.error(`${logPrefix} ❌ Backfill failed: ${e.message}`));
                }

                // Smart is only lossless when the skip start lies inside
                // its 5MB header; a chapter later than that means a cold
                // open Smart would silently eat — use the splice instead.
                const smartOk = useSmartManifest && await smartManifestCoversIntro(streamUrl, cStart);
                if (smartOk) {
                    const offset = await getByteOffset(streamUrl, cEnd);
                    if (offset > 0) {
                        manifest = generateSmartManifest(streamUrl, duration, offset, totalLength);
                        isSuccess = true;
                    }
                } else {
                    const points = await getRefinedOffsets(streamUrl, cStart, cEnd);
                    if (points) {
                        manifest = generateFragmentedManifest(streamUrl, duration, totalLength, {
                            startTime: cStart,
                            endTime: cEnd,
                            startOffset: points.startOffset,
                            endOffset: points.endOffset
                        });
                        isSuccess = true;
                    }
                }
            }
        }

        // Get Offsets if we have start and end times
        if (!isSuccess && introStart > 0 && introEnd > introStart) {
            // Same coverage gate as the chapter path: Smart drops every
            // byte between its header and the skip end, so an intro that
            // starts past the header would take the cold open with it.
            const smartOk = useSmartManifest && await smartManifestCoversIntro(streamUrl, introStart);
            if (smartOk) {
                // Smart drops every byte between its header and the
                // intro-end offset; when it fires, the intro start is
                // inside the header, so a contiguous chain span (which
                // ends at the intro start) is inside the header too and
                // is covered by the same single jump.
                const offset = await getByteOffset(streamUrl, introEnd);
                if (offset > 0) {
                    console.log(`${logPrefix} ✂️ Splicing at byte ${offset}`);
                    manifest = generateSmartManifest(streamUrl, duration, offset, totalLength);
                    isSuccess = true;
                }
            } else if (hasChain) {
                // WS4 chained skip: probe both spans and splice both
                // ranges out of the fragmented manifest. If the chain
                // span cannot be probed, fall back to the intro alone
                // rather than failing playback.
                const points = await getRefinedOffsets(streamUrl, introStart, introEnd);
                const chainPoints = points ? await getRefinedOffsets(streamUrl, chainStart, chainEnd) : null;
                if (points && chainPoints) {
                    console.log(`${logPrefix} ✂️ Chained splice: recap ${chainStart}-${chainEnd} + intro ${introStart}-${introEnd}`);
                    manifest = generateFragmentedManifest(streamUrl, duration, totalLength, [
                        { startTime: chainStart, endTime: chainEnd, startOffset: chainPoints.startOffset, endOffset: chainPoints.endOffset },
                        { startTime: introStart, endTime: introEnd, startOffset: points.startOffset, endOffset: points.endOffset }
                    ]);
                    isSuccess = true;
                } else if (points) {
                    console.log(`${logPrefix} ✂️ Splicing at bytes ${points.startOffset} - ${points.endOffset} (chain probe failed, intro only)`);
                    manifest = generateFragmentedManifest(streamUrl, duration, totalLength, {
                        startTime: introStart,
                        endTime: introEnd,
                        startOffset: points.startOffset,
                        endOffset: points.endOffset
                    });
                    isSuccess = true;
                }
            } else {
                const points = await getRefinedOffsets(streamUrl, introStart, introEnd);
                if (points) {
                    console.log(`${logPrefix} ✂️ Splicing at bytes ${points.startOffset} - ${points.endOffset}`);
                    manifest = generateFragmentedManifest(streamUrl, duration, totalLength, {
                        startTime: introStart,
                        endTime: introEnd,
                        startOffset: points.startOffset,
                        endOffset: points.endOffset
                    });
                    isSuccess = true;
                }
            }
        }

        // Fallback or Simple Skip
        // NOTE: no coverage gate needed here — this branch treats the skip
        // as starting at 0, so the range Smart "drops" (header end → skip
        // end) is entirely inside the skip region. Nothing pre-skip exists.
        if (!manifest) {
            const startTime = introEnd || introStart;
            if (startTime > 0) {
                const offset = await getByteOffset(streamUrl, startTime);

                if (offset > 0) {
                    if (useSmartManifest) {
                        manifest = generateSmartManifest(streamUrl, duration, offset, totalLength);
                    } else {
                        manifest = generateFragmentedManifest(streamUrl, duration, totalLength, {
                            startTime: 0,
                            endTime: startTime,
                            startOffset: 0,
                            endOffset: offset
                        });
                    }
                    isSuccess = true;
                } else {
                    console.warn(`${logPrefix} ⚠️ Failed to find offset for ${startTime}s`);
                }
            }
        }

        // Pass-through if all failed
        if (!manifest || !isSuccess) {
            const reason = !manifest ? "Manifest generation failed" : "Unknown error";
            console.log(`${logPrefix} ⚠️ ${reason}. Fallback mode...`);
            console.log(`${logPrefix} 🐛 Debug Info: IntroStart=${introStart}, IntroEnd=${introEnd}, Duration=${duration}, Length=${totalLength}`);

            if (clientInfo.needsConstrainedPlayer) {
                console.log(`${logPrefix} 🛡️ ${clientInfo.client} client - redirecting to original stream`);
                res.set('Access-Control-Allow-Origin', '*');
                return res.redirect(302, streamUrl);
            }

            // Desktop/iOS can handle the fragmented manifest even if not perfect
            manifest = generateFragmentedManifest(streamUrl, duration, totalLength, null);
            isSuccess = true;
        }

        // Cache the manifest
        cacheService.setManifest(cacheKey, manifest);

        res.set('Content-Type', 'application/vnd.apple.mpegurl');
        res.send(manifest);

    } catch (e) {
        console.error(`${logPrefix} ❌ Proxy Error: ${e.message}`);
        console.log(`${logPrefix} 🔄 Fallback: Redirecting to original stream`);
        res.redirect(req.query.stream);
    }
});

// Voting Redirects
router.get('/vote/:action/:videoId', (req, res) => {
    const { action, videoId } = req.params;
    const { stream, start, end } = req.query;
    const baseUrl = publicBase(req);

    // Attribution only from a verified OIDC identity; the ?user=
    // query param is caller-supplied and was previously trusted,
    // letting anyone write stats onto another user's account (F6).
    const oidcSub = (req.oidc && typeof req.oidc.isAuthenticated === 'function'
        && req.oidc.isAuthenticated() && req.oidc.user) ? req.oidc.user.sub : null;
    const userId = oidcSub ? `oidc:${oidcSub}` : 'anonymous';
    console.log(`[Vote] 🗳️ User ${userId.substr(0, 6)} voted ${action.toUpperCase()} on ${videoId}`);

    userService.updateUserStats(userId, {
        votes: 1,
        videoId: videoId
    });

    if (action === 'up' || action === 'down') {
        eventsService.recordFromRequest({
            type: 'vote',
            vote: action,
            videoId,
            endpoint: '/vote',
            client: 'stremio',
            visitor: eventsService.visitorHashForActor('user:' + userId)
        }, req, '/vote');
    }

    if (action === 'down') {
        const originalUrl = decodeURIComponent(stream || '');
        if (!isSafeUrl(originalUrl)) {
            return res.status(400).send('Invalid stream URL');
        }
        console.log(`[Vote] ⬇️ Redirecting to original stream`);
        res.redirect(originalUrl);
    } else {
        const proxyUrl = `${baseUrl}/hls/manifest.m3u8?stream=${stream}&start=${start}&end=${end}`;
        console.log(`[Vote] ⬆️ Redirecting to skip stream`);
        res.redirect(proxyUrl);
    }
});

module.exports = router;
