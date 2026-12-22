const { spawn } = require('child_process');
const axios = require('axios'); // Requires axios
const { PROBE } = require('../config/constants');
const log = require('../utils/logger').hls;
let ffprobePath = 'ffprobe';

// We rely on 'ffprobe' being in the PATH (Docker/Linux or System install)
// Static binaries are handled by the caller (server.js) if necessary
// But default to 'ffprobe' string
try {
    if (process.platform === 'win32') {
        ffprobePath = require('ffprobe-static').path;
    }
} catch { /* ignore optional ffprobe-static */ }

const { getCachedProbe, setCachedProbe } = require('./cache-service');
const { detectContainer } = require('../utils/container-detection');

// Both manifest generators lead with this many bytes of the file. The
// Smart manifest serves ONLY this header plus the post-skip tail, so any
// pre-skip content past the header is dropped unless the intro starts
// inside it (see smartManifestCoversIntro).
const SMART_HEADER_SIZE = 5000000;


// SSRF protection lives in one shared module (src/utils/ssrf.js): the old
// per-file copies only string-matched a few literal prefixes and missed
// DNS-resolved private addresses, CGNAT, mapped IPv6, and redirect hops.
const { isSafeUrl, resolveAndCheck, fetchFollowingSafeRedirects } = require('../utils/ssrf');

/**
 * Walks the top-level MP4 box headers in a buffer (typically the file's
 * first bytes) and reports moov placement:
 *   true  — a moov box appears before any mdat box (faststart)
 *   false — an mdat box appears before any moov box (moov lives later,
 *           in practice at the end of the file)
 *   null  — neither box header was found / the buffer is truncated or
 *           not parseable as MP4 boxes (unknown — callers fail open)
 */
function parseMp4BoxOrder(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 8) return null;
    let offset = 0;
    while (offset + 8 <= buffer.length) {
        const size32 = buffer.readUInt32BE(offset);
        const type = buffer.toString('ascii', offset + 4, offset + 8);
        if (type === 'moov') return true;
        if (type === 'mdat') return false;
        let boxSize;
        if (size32 === 1) {
            // 64-bit largesize follows the type
            if (offset + 16 > buffer.length) return null;
            boxSize = Number(buffer.readBigUInt64BE(offset + 8));
        } else if (size32 === 0) {
            // Box extends to EOF — it is the last box and its header told
            // us nothing about moov (mdat handled above).
            return null;
        } else {
            boxSize = size32;
        }
        if (boxSize < 8) return null; // corrupt header
        offset += boxSize;
    }
    return null;
}

/**
 * Fetches the first bytes of a remote file (Range request, stream cut off
 * once we have enough) and classifies MP4 moov placement via
 * parseMp4BoxOrder. Returns true/false/null; null on any failure so the
 * probe pipeline fails open to its previous behavior.
 */
async function detectFaststart(url) {
    const PREFIX_BYTES = 256 * 1024;
    try {
        const res = await axios.get(url, {
            headers: { Range: `bytes=0-${PREFIX_BYTES - 1}` },
            responseType: 'stream',
            maxRedirects: 5,
            timeout: 10000,
            validateStatus: (status) => status >= 200 && status < 400
        });
        const buf = await new Promise((resolve) => {
            const chunks = [];
            let collected = 0;
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                try { res.data.destroy(); } catch { /* already ended */ }
                resolve(Buffer.concat(chunks));
            };
            res.data.on('data', (chunk) => {
                chunks.push(chunk);
                collected += chunk.length;
                if (collected >= PREFIX_BYTES) finish();
            });
            res.data.on('end', finish);
            res.data.on('error', finish);
        });
        return parseMp4BoxOrder(buf);
    } catch (e) {
        log.warn({ err: e.message }, 'Faststart probe failed');
        return null;
    }
}

/**
 * Follows redirects to get the final direct URL and Contents-Length
 */
async function getStreamDetails(url) {
    if (!(await resolveAndCheck(url))) return { finalUrl: url, contentLength: null, duration: null, faststart: null };

    // Check cache first
    const cacheKey = `details:${url}`;
    const cached = getCachedProbe(cacheKey);
    if (cached) return cached;

    try {
        const { res: response, finalUrl } = await fetchFollowingSafeRedirects(axios, url, {
            method: 'HEAD',
            maxHops: 5
        });

        const contentLength = response.headers['content-length'] ? parseInt(response.headers['content-length']) : null;

        // Try to get duration via ffprobe (needed for accurate fragmentation)
        let duration = null;
        try {
            const args = [
                '-v', 'error',
                '-protocol_whitelist', 'file,http,https,tcp,tls',
                '-show_entries', 'format=duration',
                '-of', 'default=noprint_wrappers=1:nokey=1',
                finalUrl
            ];
            const proc = spawn(ffprobePath, args);
            const killTimer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* already gone */ } }, 20000);
            let stdout = '';
            proc.stdout.on('data', (d) => stdout += d);
            const exitCode = await new Promise(r => proc.on('close', r));
            clearTimeout(killTimer);
            if (exitCode === 0 && stdout.trim()) duration = parseFloat(stdout.trim());
        } catch (e) {
            log.warn({ err: e.message }, 'Failed to get duration via ffprobe');
        }

        // Moov placement only matters (and is only defined) for MP4. The
        // result rides along in the cached details object, so the extra
        // prefix fetch happens at most once per probe-cache lifetime.
        let faststart = null;
        if (detectContainer(finalUrl) === 'mp4') {
            faststart = await detectFaststart(finalUrl);
        }

        const res = { finalUrl, contentLength, duration, faststart };
        setCachedProbe(cacheKey, res);
        return res;
    } catch (e) {
        log.warn({ err: e.message }, 'HEAD request failed. Using original URL.');
        return { finalUrl: url, contentLength: null, duration: null, faststart: null };
    }
}

/**
 * Probes a remote stream to find the byte offset for a given timestamp.
 * Uses 'read_intervals' which works on direct links.
 */
async function getByteOffset(url, startTime) {
    const cacheKey = `byte:${url}:${startTime}`;
    const cached = getCachedProbe(cacheKey);
    if (cached !== null) {
        log.info({ startTime }, 'Using cached byte offset');
        return cached;
    }

    return new Promise((resolve) => {
        // Arguments for ffprobe with read_intervals
        // We ensure we read significantly PAST the start time to find a keyframe
        // Increased to 60s to handle sparse keyframes
        // Optimized: Reduced interval to +10s
        const args = [
            '-read_intervals', `${startTime}%+10`,
            '-select_streams', 'v:0',
            '-show_entries', 'packet=pos,pts_time',
            '-show_packets',
            '-analyzeduration', '10000000',
            '-probesize', '10000000',
            '-v', 'error',
            '-protocol_whitelist', 'file,http,https,tcp,tls',
            '-of', 'json',
            url
        ];

        log.info({ startTime }, 'Spawning ffprobe');
        const proc = spawn(ffprobePath, args);

        const timeout = setTimeout(() => {
            log.warn({ startTime }, 'FFprobe timeout. Killing.');
            proc.kill('SIGKILL');
            resolve(0);
        }, PROBE.TIMEOUT_MS);

        let stdout = '';
        let stderr = '';

        proc.stdout.on('data', (data) => stdout += data);
        proc.stderr.on('data', (data) => stderr += data);

        proc.on('close', (code) => {
            clearTimeout(timeout);
            if (code !== 0) {
                log.warn({ code, stderr }, 'FFprobe exited with error');
                return resolve(0);
            }

            try {
                const data = JSON.parse(stdout);

                if (!data.packets || data.packets.length === 0) {
                    log.warn({ stderr }, 'No packets found (Packets array empty)');
                    return resolve(0);
                }

                // Check first packet
                const firstPkt = data.packets[0];
                const firstPts = parseFloat(firstPkt.pts_time);
                log.info({ firstPts, pos: firstPkt.pos }, 'First packet found');

                // If the first packet is WAY off (e.g. 0 when we asked for 90), seeking failed
                if (firstPts < (startTime - 20)) {
                    log.warn({ startTime, firstPts }, 'Seek failed? Requested time significantly different from first packet.');
                    // If we are somewhat close (e.g. 70s for 90s), we might accept it? 
                    // No, 20s drift is too much.
                    return resolve(0);
                }

                // Find the first packet >= startTime
                const packet = data.packets.find(p => parseFloat(p.pts_time) >= startTime);

                if (packet && packet.pos) {
                    log.info({ pos: packet.pos, pts: packet.pts_time }, 'Found precise offset');
                    const pos = parseInt(packet.pos);
                    setCachedProbe(cacheKey, pos);
                    resolve(pos);
                } else if (firstPkt.pos) {
                    // Fallback: If we couldn't find exact >= start, but we have *something* close (e.g. 88s for 90s)
                    // We take the closest one we have.
                    log.info({ firstPts }, 'Exact >= seek failed, using closest packet');
                    const pos = parseInt(firstPkt.pos);
                    setCachedProbe(cacheKey, pos);
                    resolve(pos);
                } else {
                    resolve(0);
                }
            } catch (e) {
                log.error({ err: e.message, stderr }, 'Parse error');
                resolve(0);
            }
        });
    });
}

/**
 * Generates an HLS playlist (m3u8) that plays a remote file starting from a specific byte offset.
 * @param {string} videoUrl - The original remote video URL.
 * @param {number} duration - Total duration of the video (optional, but good for EXTINF).
 * @param {number} byteOffset - The start byte offset.
 * @returns {string} - The m3u8 content.
 */
/**
 * The Smart manifest serves [0, SMART_HEADER_SIZE) and then jumps straight
 * to the skip-end offset — bytes between the header and the skip end are
 * never fetched. That is only lossless when the skip START also lies
 * inside the header: everything before the skip is then served, and
 * everything from the skip start onward is either header or tail.
 * If the intro starts past the header (long cold open), Smart would
 * silently drop real content; the fragmented splice must be used instead.
 *
 * Returns true when Smart is provably lossless for this skip start.
 * A failed offset probe (offset 0) returns false: when coverage cannot be
 * proven, prefer the safe path over risking dropped content.
 */
async function smartManifestCoversIntro(url, skipStart) {
    if (!skipStart || skipStart <= 0) return true; // skip starts at 0: header covers all pre-skip content (there is none)
    const startOffset = await getByteOffset(url, skipStart);
    return startOffset > 0 && startOffset <= SMART_HEADER_SIZE;
}

function generateSmartManifest(videoUrl, duration, byteOffset, totalLength) {
    const headerSize = SMART_HEADER_SIZE;
    const len2 = totalLength ? (totalLength - byteOffset) : 99999999999;

    let m3u8 = `#EXTM3U
#EXT-X-VERSION:4
#EXT-X-TARGETDURATION:${Math.ceil(duration || 7200)}
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-ALLOW-CACHE:YES
#EXT-X-INDEPENDENT-SEGMENTS

#EXTINF:1,
#EXT-X-BYTERANGE:${headerSize}@0
${videoUrl}

#EXT-X-DISCONTINUITY
#EXTINF:${Math.ceil(duration || 7200)},
#EXT-X-BYTERANGE:${len2}@${byteOffset}
${videoUrl}

#EXT-X-ENDLIST`;

    return m3u8;
}

/**
 * EXPERIMENT (arch plan item 4, flag-gated at the route): an HLS
 * Interstitials variant of the wrapper playlist. The primary playlist
 * contains the FULL file (nothing excised — a single byte-range segment);
 * each skip range is expressed as an EXT-X-DATERANGE interstitial whose
 * X-RESUME-OFFSET tells a supporting player to resume the primary at the
 * skip end. Players without interstitial support ignore the tag and play
 * the intro — graceful degradation, unlike the splice.
 *
 * Timing is anchored with EXT-X-PROGRAM-DATE-TIME on the media segment;
 * each DATERANGE START-DATE is anchor + skip start. No X-RESTRICT is set,
 * so seeking back into the intro stays possible.
 *
 * @param {string} videoUrl
 * @param {number} duration - seconds (may be null → TARGETDURATION falls back)
 * @param {number} totalLength - bytes (may be null → range omits length cap)
 * @param {Array<{start:number,end:number}>} skips
 * @param {string} assetPlaylistUrl - absolute URL of the interstitial asset playlist
 * @param {Date} [anchorDate] - PROGRAM-DATE-TIME anchor (defaults to now)
 */
function generateInterstitialManifest(videoUrl, duration, totalLength, skips, assetPlaylistUrl, anchorDate) {
    const anchor = anchorDate ? new Date(anchorDate) : new Date();
    const anchorIso = anchor.toISOString();
    const realDuration = duration || 7200;

    let m3u8 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:${Math.ceil(realDuration)}
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-ALLOW-CACHE:YES
#EXT-X-INDEPENDENT-SEGMENTS
`;

    (skips || []).forEach((skip, i) => {
        const startDate = new Date(anchor.getTime() + Math.round(skip.start * 1000)).toISOString();
        const resumeOffset = (skip.end - skip.start).toFixed(3);
        m3u8 += `#EXT-X-DATERANGE:ID="introhater-skip-${i}",CLASS="com.apple.hls.interstitial",START-DATE="${startDate}",X-ASSET-URI="${assetPlaylistUrl}",X-RESUME-OFFSET=${resumeOffset},X-CONTENT-MAY-VARY="NO",X-TIMELINE-OCCUPIES="POINT",X-TIMELINE-STYLE="HIGHLIGHT"\n`;
    });

    m3u8 += `#EXT-X-PROGRAM-DATE-TIME:${anchorIso}
#EXTINF:${realDuration.toFixed(3)},
#EXT-X-BYTERANGE:${totalLength || 99999999999}@0
${videoUrl}

#EXT-X-ENDLIST`;

    return m3u8;
}

/**
 * Probes two timestamps (Intro Start & Intro End) in one go.
 * Returns precise byte offsets for both.
 */
async function getRefinedOffsets(url, startSec, endSec) {
    const cacheKey = `refined:${url}:${startSec}:${endSec}`;
    const cached = getCachedProbe(cacheKey);
    if (cached) {
        log.info({ startSec, endSec }, 'Using cached refined offsets');
        return cached;
    }

    return new Promise((resolve) => {
        // We probe both intervals in one command to save overhead
        // ffprobe read_intervals syntax: start%+duration,start2%+duration
        // Optimized: Reduced interval to +10s, added analyzeduration/probesize limits
        const interval = `${startSec}%+10,${endSec}%+10`;

        const args = [
            '-read_intervals', interval,
            '-select_streams', 'v:0',
            '-show_entries', 'packet=pos,pts_time',
            '-show_packets',
            '-analyzeduration', '10000000', // 10MB limit
            '-probesize', '10000000',       // 10MB limit
            '-v', 'error',
            '-protocol_whitelist', 'file,http,https,tcp,tls',
            '-of', 'json',
            url
        ];

        log.info({ startSec, endSec }, 'Probing splice points');
        const proc = spawn(ffprobePath, args);

        const timeout = setTimeout(() => {
            log.warn('FFprobe splice probe timeout. Killing.');
            proc.kill('SIGKILL');
            resolve(null);
        }, PROBE.SPLICE_TIMEOUT_MS);

        let stdout = '';
        let stderr = '';

        proc.stdout.on('data', (data) => stdout += data);
        proc.stderr.on('data', (data) => stderr += data);

        proc.on('close', (code) => {
            clearTimeout(timeout);
            if (code !== 0) {
                log.warn({ code }, 'Probe failed');
                return resolve(null);
            }

            try {
                const data = JSON.parse(stdout);
                if (!data.packets || data.packets.length === 0) return resolve(null);

                // Helper to find closest packet to target
                const findPacket = (target) => {
                    // Try to find one >= target
                    let p = data.packets.find(pkt => parseFloat(pkt.pts_time) >= target);
                    // Or ANY packet close to it?
                    if (!p) {
                        // Fallback to last packet if we are close?
                        // Filter packets around target
                        const candidates = data.packets.filter(pkt => Math.abs(parseFloat(pkt.pts_time) - target) < 10);
                        if (candidates.length > 0) p = candidates[0]; // Just take first close one
                    }
                    return p;
                };

                const startPkt = findPacket(startSec);
                const endPkt = findPacket(endSec);

                if (startPkt && endPkt) {
                    log.info({ startPts: startPkt.pts_time, startPos: startPkt.pos, endPts: endPkt.pts_time, endPos: endPkt.pos }, 'Splice points found');
                    const res = {
                        startOffset: parseInt(startPkt.pos),
                        endOffset: parseInt(endPkt.pos)
                    };
                    setCachedProbe(cacheKey, res);
                    return resolve(res);
                } else {
                    const lastPkt = data.packets[data.packets.length - 1];
                    const maxTime = lastPkt ? lastPkt.pts_time : "unknown";
                    log.warn({ startSec, endSec, maxTime }, 'Could not find packets for both points');
                    resolve(null);
                }
            } catch (e) {
                log.error({ err: e.message }, 'Parse error');
                resolve(null);
            }
        });
    });
}

/**
 * Extracts chapters from a remote video file using ffprobe.
 */
async function getChapters(url) {
    return new Promise((resolve) => {
        const args = [
            '-show_chapters',
            '-v', 'error',
            '-protocol_whitelist', 'file,http,https,tcp,tls',
            '-of', 'json',
            url
        ];

        log.info({ url }, 'Probing chapters');
        const proc = spawn(ffprobePath, args);

        const timeout = setTimeout(() => {
            log.warn('FFprobe chapter probe timeout. Killing.');
            proc.kill('SIGKILL');
            resolve([]);
        }, PROBE.CHAPTER_TIMEOUT_MS);

        let stdout = '';
        let stderr = '';

        proc.stdout.on('data', (data) => stdout += data);
        proc.stderr.on('data', (data) => stderr += data);

        proc.on('close', (code) => {
            clearTimeout(timeout);
            if (code !== 0) {
                log.warn({ code, stderr }, 'Chapter probe failed');
                return resolve([]);
            }

            try {
                const data = JSON.parse(stdout);
                if (!data.chapters || data.chapters.length === 0) return resolve([]);

                const chapters = data.chapters.map(c => ({
                    startTime: parseFloat(c.start_time),
                    endTime: parseFloat(c.end_time),
                    title: c.tags ? (c.tags.title || c.tags.TITLE || 'Chapter') : 'Chapter'
                }));

                log.info({ count: chapters.length }, 'Found chapters');
                resolve(chapters);
            } catch (e) {
                log.error({ err: e.message }, 'Chapter parse error');
                resolve([]);
            }
        });
    });
}

function generateSpliceManifest(videoUrl, duration, startOffset, endOffset, totalLength) {
    // Legacy single-segment splice manifest
    const len1 = startOffset;
    const len2 = totalLength ? (totalLength - endOffset) : 99999999999;

    return `#EXTM3U
#EXT-X-VERSION:4
#EXT-X-TARGETDURATION:7200
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-ALLOW-CACHE:YES
#EXT-X-INDEPENDENT-SEGMENTS

#EXTINF:100,
#EXT-X-BYTERANGE:${len1}@0
${videoUrl}

#EXTINF:7100,
#EXT-X-BYTERANGE:${len2}@${endOffset}
${videoUrl}

#EXT-X-ENDLIST`;
}

function generateFragmentedManifest(videoUrl, duration, totalLength, skipPoints = null) {
    const SEGMENT_DURATION = 10;
    const headerSize = SMART_HEADER_SIZE;
    const realDuration = duration || 7200;
    const avgBitrate = totalLength ? (totalLength / realDuration) : (2500000 / 8); // Fallback to 2.5Mbps

    let m3u8 = `#EXTM3U
#EXT-X-VERSION:4
#EXT-X-TARGETDURATION:${SEGMENT_DURATION}
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-ALLOW-CACHE:YES
#EXT-X-INDEPENDENT-SEGMENTS

#EXTINF:1,
#EXT-X-BYTERANGE:${headerSize}@0
${videoUrl}
`;

    let currentTime = 0;
    let currentByte = headerSize;

    // Phase 0 WS4: skipPoints may be a single span (every legacy caller)
    // or an array of spans (a chained recap+intro under MERGE_V2).
    // Normalize to a start-sorted array; the zero- and one-span paths
    // behave exactly as the single-span code always did.
    const spans = (!skipPoints ? [] : (Array.isArray(skipPoints) ? skipPoints : [skipPoints]))
        .filter(s => s && s.endTime > s.startTime)
        .map(s => ({
            startTime: s.startTime,
            endTime: s.endTime,
            startOffset: s.startOffset !== undefined ? s.startOffset : -1,
            endOffset: s.endOffset !== undefined ? s.endOffset : -1
        }))
        .sort((a, b) => a.startTime - b.startTime);
    const firstSpan = spans[0] || null;

    // VBR mitigation (HLS review §3.2): a single whole-file average bitrate
    // makes synthetic segment boundaries drift from real byte positions on
    // variable-bitrate files. The probed skip offsets are exact, so anchor
    // on them: derive a LOCAL bitrate for the pre-skip region from
    // (startOffset / startTime) and for the post-skip tail from
    // (remaining bytes / remaining time). Drift is then bounded within each
    // region instead of accumulating across the whole file, and both skip
    // boundaries land exactly on the probed offsets.
    let activeBitrate = avgBitrate;
    if (firstSpan && firstSpan.startOffset > 0 && firstSpan.startTime > 0) {
        activeBitrate = firstSpan.startOffset / firstSpan.startTime;
    }

    let segmentsAdded = 0;

    while (currentTime < realDuration) {
        // Handle Skip — inside any span's zone, jump to its end.
        const activeSpan = spans.find(s => currentTime >= s.startTime && currentTime < s.endTime);
        if (activeSpan) {
            // We are inside the skip zone. Jump to the end of the skip.
            currentTime = activeSpan.endTime;
            currentByte = activeSpan.endOffset !== -1 ? activeSpan.endOffset : (activeSpan.endTime * avgBitrate);
            if (totalLength && activeSpan.endOffset > 0 && realDuration > activeSpan.endTime) {
                activeBitrate = (totalLength - activeSpan.endOffset) / (realDuration - activeSpan.endTime);
            }
            m3u8 += `\n#EXT-X-DISCONTINUITY\n`;
            continue;
        }

        let segDur = Math.min(SEGMENT_DURATION, realDuration - currentTime);
        let segLen = Math.floor(segDur * activeBitrate);

        // Never overshoot the next probed skip-start offset: the last
        // pre-skip segment ends exactly where that skip actually begins.
        const nextSpan = spans.find(s => s.startTime > currentTime);
        if (nextSpan && nextSpan.startOffset > 0 && currentTime < nextSpan.startTime) {
            segLen = Math.min(segLen, nextSpan.startOffset - currentByte);
            if (segLen <= 0) {
                // Header alone already covers the skip start (very short
                // intro); jump straight into the skip branch.
                currentTime = nextSpan.startTime;
                continue;
            }
        }

        // Ensure we don't go past totalLength
        if (totalLength && (currentByte + segLen) > totalLength) {
            segLen = totalLength - currentByte;
        }

        // The final segment absorbs any floor() remainder so the playlist
        // ends exactly at EOF instead of a few bytes short.
        if (totalLength && currentTime + segDur >= realDuration) {
            segLen = totalLength - currentByte;
        }

        if (segLen <= 0 && segmentsAdded > 0) break;

        m3u8 += `#EXTINF:${segDur.toFixed(3)},
#EXT-X-BYTERANGE:${segLen}@${currentByte}
${videoUrl}
`;

        currentTime += segDur;
        currentByte += segLen;
        segmentsAdded++;

        if (segmentsAdded > 2000) break; // Safety break
    }

    m3u8 += `#EXT-X-ENDLIST`;
    return m3u8;
}

/**
 * @deprecated NOT used for skip — debrid m3u8 playlist patching does not skip in Stremio.
 * Kept for reference; HLS routes passthrough transcode m3u8 URLs instead.
 * @param {string} playlistUrl - The external M3U8 URL.
 * @param {number|null} skipStart - Intro start time in seconds.
 * @param {number|null} skipEnd - Intro end time in seconds.
 * @returns {Promise<string>} - The patched M3U8 content.
 */
async function processExternalPlaylist(playlistUrl, skipStart = null, skipEnd = null) {
    try {
        const { res: response } = await fetchFollowingSafeRedirects(axios, playlistUrl, { method: 'GET', maxHops: 3 });
        const originalM3u8 = response.data;
        const lines = originalM3u8.split('\n');

        // Base URL for resolving relative segments
        // If playlistUrl is http://example.com/path/playlist.m3u8?token=123
        // Base is http://example.com/path/
        const urlObj = new URL(playlistUrl);
        const pathDir = urlObj.pathname.substring(0, urlObj.pathname.lastIndexOf('/') + 1);
        const baseUrl = `${urlObj.origin}${pathDir}`;
        const queryParams = urlObj.search; // ?token=123

        let patchedM3u8 = '';
        let currentTime = 0;
        let discontinuityPending = false;

        const isMaster = originalM3u8.includes('#EXT-X-STREAM-INF');

        for (let i = 0; i < lines.length; i++) {
            let line = lines[i].trim();
            if (!line) continue;

            // Pass through headers/metadata
            if (line.startsWith('#')) {
                if (line.startsWith('#EXTINF:')) {
                    // #EXTINF:10.000,
                    const durationStr = line.substring(8).split(',')[0];
                    const duration = parseFloat(durationStr);

                    // Skip Logic (Only for Media Playlists)
                    if (!isMaster && skipStart !== null && skipEnd !== null) {
                        const segmentStart = currentTime;
                        const segmentEnd = currentTime + duration;

                        // Check overlap with skip range
                        const isBefore = segmentEnd <= skipStart;
                        const isAfter = segmentStart >= skipEnd;

                        if (!isBefore && !isAfter) {
                            // Drop this segment
                            currentTime += duration;
                            discontinuityPending = true;
                            // Also skip the next line which is the URL
                            i++;
                            continue;
                        }
                    }

                    currentTime += duration;
                }

                patchedM3u8 += line + '\n';
            } else {
                // This is a URL line
                if (discontinuityPending) {
                    patchedM3u8 += '#EXT-X-DISCONTINUITY\n';
                    discontinuityPending = false;
                }

                let segmentUrl = line;
                // Rewrite to absolute if relative
                if (!segmentUrl.startsWith('http')) {
                    segmentUrl = baseUrl + segmentUrl;
                }

                // Append original query params (token) if not present
                if (queryParams) {
                    // Check if segment already has params
                    const separator = segmentUrl.includes('?') ? '&' : '?';
                    segmentUrl += separator + queryParams.substring(1);
                }

                patchedM3u8 += segmentUrl + '\n';
            }
        }

        return patchedM3u8;

    } catch (e) {
        log.error({ err: e.message, playlistUrl }, 'Failed to process external playlist');
        throw e;
    }
}

module.exports = {
    getStreamDetails,
    getByteOffset,
    generateSmartManifest,
    getRefinedOffsets,
    generateSpliceManifest,
    getChapters,
    generateFragmentedManifest,
    processExternalPlaylist,
    smartManifestCoversIntro,
    parseMp4BoxOrder,
    detectFaststart,
    generateInterstitialManifest,
    SMART_HEADER_SIZE
};
