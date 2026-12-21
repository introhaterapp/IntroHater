/**
 * Item 3 (architecture plan) — cold-open fix.
 *
 * (a) Smart manifest is only chosen when the intro start lies inside its
 *     5MB header (smartManifestCoversIntro); otherwise the fragmented
 *     splice must be used.
 * (b) The fragmented splice tiles the pre-skip region with NO byte gaps.
 * (c) parseMp4BoxOrder classifies faststart / moov-at-end / unknown.
 * (d) A non-faststart flag steers constrained (strict) clients to Direct
 *     via canByteRangeSkipOnClient and leaves lenient clients alone.
 */
const { Readable } = require('stream');
const { EventEmitter } = require('events');
const axios = require('axios');
const child_process = require('child_process');
const hlsProxy = require('../../src/services/hls-proxy');
const cacheService = require('../../src/services/cache-service');
const { canByteRangeSkipOnClient } = require('../../src/utils/container-detection');

jest.mock('axios');
// SSRF gate stubbed open: this suite tests HLS behavior with mocked axios;
// the gate itself is covered by ssrf.test.js. (The sandbox resolver also
// maps public names into a reserved range, which would make these tests
// environment-dependent if the real gate ran.)
jest.mock('../../src/utils/ssrf', () => ({
    isSafeUrl: jest.fn(() => true),
    resolveAndCheck: jest.fn(async () => true),
    fetchFollowingSafeRedirects: jest.fn(async (axios, url, opts = {}) => {
        const method = (opts.method || 'GET').toLowerCase();
        const res = await axios[method](url, opts);
        const reported = res && res.request && res.request.res && res.request.res.responseUrl;
        return { res, finalUrl: reported || url };
    })
}));

jest.mock('child_process');

// Builds a synthetic MP4 prefix: a sequence of top-level boxes with the
// given types and payload sizes.
function mp4Prefix(boxes) {
    const parts = [];
    for (const [type, payloadLen] of boxes) {
        const header = Buffer.alloc(8);
        header.writeUInt32BE(payloadLen + 8, 0);
        header.write(type, 4, 'ascii');
        parts.push(header, Buffer.alloc(payloadLen));
    }
    return Buffer.concat(parts);
}

function mockFfprobePackets(packets) {
    const mockProc = new EventEmitter();
    mockProc.stdout = new EventEmitter();
    mockProc.stderr = new EventEmitter();
    mockProc.kill = jest.fn();
    child_process.spawn.mockReturnValue(mockProc);
    setTimeout(() => {
        mockProc.stdout.emit('data', JSON.stringify({ packets }));
        mockProc.emit('close', 0);
    }, 5);
    return mockProc;
}

describe('parseMp4BoxOrder (c)', () => {
    it('moov before mdat → faststart true', () => {
        const buf = mp4Prefix([['ftyp', 16], ['moov', 100], ['mdat', 1000]]);
        expect(hlsProxy.parseMp4BoxOrder(buf)).toBe(true);
    });

    it('mdat before moov → faststart false', () => {
        const buf = mp4Prefix([['ftyp', 16], ['free', 8], ['mdat', 1000], ['moov', 100]]);
        expect(hlsProxy.parseMp4BoxOrder(buf)).toBe(false);
    });

    it('skips over wide/free boxes to find moov', () => {
        const buf = mp4Prefix([['ftyp', 16], ['wide', 0], ['free', 500], ['moov', 10], ['mdat', 10]]);
        expect(hlsProxy.parseMp4BoxOrder(buf)).toBe(true);
    });

    it('garbage buffer → null (unknown, fail open)', () => {
        expect(hlsProxy.parseMp4BoxOrder(Buffer.from('not an mp4 file at all'))).toBeNull();
    });

    it('truncated buffer (box size runs past end, no moov/mdat header) → null', () => {
        const buf = mp4Prefix([['ftyp', 16]]).subarray(0, 12); // half a box
        expect(hlsProxy.parseMp4BoxOrder(buf)).toBeNull();
    });

    it('non-buffer / tiny input → null', () => {
        expect(hlsProxy.parseMp4BoxOrder(null)).toBeNull();
        expect(hlsProxy.parseMp4BoxOrder(Buffer.alloc(4))).toBeNull();
    });
});

describe('detectFaststart (c, via mocked range fetch)', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        cacheService._probeCache.clear();
    });

    it('returns true for a faststart prefix', async () => {
        const buf = mp4Prefix([['ftyp', 16], ['moov', 64], ['mdat', 500]]);
        axios.get.mockResolvedValue({ data: Readable.from([buf]) });
        await expect(hlsProxy.detectFaststart('http://cdn.example/movie.mp4')).resolves.toBe(true);
    });

    it('returns false for a moov-at-end prefix', async () => {
        const buf = mp4Prefix([['ftyp', 16], ['mdat', 500], ['moov', 64]]);
        axios.get.mockResolvedValue({ data: Readable.from([buf]) });
        await expect(hlsProxy.detectFaststart('http://cdn.example/movie.mp4')).resolves.toBe(false);
    });

    it('returns null when the fetch fails (fail open)', async () => {
        axios.get.mockRejectedValue(new Error('boom'));
        await expect(hlsProxy.detectFaststart('http://cdn.example/movie.mp4')).resolves.toBeNull();
    });

    it('getStreamDetails carries faststart for MP4 and skips the probe for MKV', async () => {
        const buf = mp4Prefix([['ftyp', 16], ['moov', 64], ['mdat', 500]]);
        axios.head.mockResolvedValue({
            request: { res: { responseUrl: 'http://cdn.example/movie.mp4' } },
            headers: { 'content-length': '9999' }
        });
        axios.get.mockResolvedValue({ data: Readable.from([buf]) });

        const mp4 = await hlsProxy.getStreamDetails('http://cdn.example/movie.mp4');
        expect(mp4.faststart).toBe(true);

        axios.get.mockClear();
        axios.head.mockResolvedValue({
            request: { res: { responseUrl: 'http://cdn.example/movie.mkv' } },
            headers: { 'content-length': '9999' }
        });
        const mkv = await hlsProxy.getStreamDetails('http://cdn.example/movie.mkv');
        expect(mkv.faststart).toBeNull();
        expect(axios.get).not.toHaveBeenCalled(); // no prefix fetch wasted on MKV
    });
});

describe('smartManifestCoversIntro (a)', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        cacheService._probeCache.clear();
    });

    it('skip starting at 0 is always covered (and never probes)', async () => {
        await expect(hlsProxy.smartManifestCoversIntro('http://v.mp4', 0)).resolves.toBe(true);
        expect(child_process.spawn).not.toHaveBeenCalled();
    });

    it('intro start offset inside the 5MB header → Smart is lossless', async () => {
        // Intro starts at 120s; ffprobe reports its first packet at 3.1MB.
        mockFfprobePackets([
            { pts_time: '119.90', pos: '3000000' },
            { pts_time: '120.00', pos: '3100000' }
        ]);
        await expect(hlsProxy.smartManifestCoversIntro('http://v.mp4', 120)).resolves.toBe(true);
    });

    it('intro start offset past the 5MB header → Smart would drop the cold open', async () => {
        // Long cold open: intro starts at 120s but its bytes begin at 9MB —
        // Smart would never fetch 5MB..9MB of actual episode.
        mockFfprobePackets([
            { pts_time: '119.90', pos: '8900000' },
            { pts_time: '120.00', pos: '9000000' }
        ]);
        await expect(hlsProxy.smartManifestCoversIntro('http://v.mp4', 120)).resolves.toBe(false);
    });

    it('failed offset probe → not provably covered → safe path', async () => {
        const mockProc = new EventEmitter();
        mockProc.stdout = new EventEmitter();
        mockProc.stderr = new EventEmitter();
        mockProc.kill = jest.fn();
        child_process.spawn.mockReturnValue(mockProc);
        setTimeout(() => mockProc.emit('close', 1), 5);
        await expect(hlsProxy.smartManifestCoversIntro('http://v.mp4', 120)).resolves.toBe(false);
    });
});

describe('fragmented splice pre-skip region has no byte gaps (b)', () => {
    function byteRanges(m3u8) {
        return [...m3u8.matchAll(/#EXT-X-BYTERANGE:(\d+)@(\d+)/g)]
            .map(m => ({ len: Number(m[1]), off: Number(m[2]) }));
    }

    it('ranges tile [0, startOffset) contiguously, then jump to endOffset', () => {
        const m3u8 = hlsProxy.generateFragmentedManifest('http://video.mp4', 3600, 100_000_000, {
            startTime: 60,
            endTime: 150,
            startOffset: 8_000_000,
            endOffset: 20_000_000
        });
        const ranges = byteRanges(m3u8);
        const preSkip = ranges.filter(r => r.off + r.len <= 8_000_000);

        // First range starts at 0; every subsequent pre-skip range starts
        // exactly where the previous ended — no dropped cold-open bytes.
        expect(preSkip[0].off).toBe(0);
        for (let i = 1; i < preSkip.length; i++) {
            expect(preSkip[i].off).toBe(preSkip[i - 1].off + preSkip[i - 1].len);
        }
        // The pre-skip region ends exactly at the probed skip start.
        const lastPre = preSkip[preSkip.length - 1];
        expect(lastPre.off + lastPre.len).toBe(8_000_000);
    });
});

describe('canByteRangeSkipOnClient faststart steering (d)', () => {
    const constrained = { needsConstrainedPlayer: true };  // web / Android / TV class
    const lenient = { needsConstrainedPlayer: false };      // desktop class

    it('non-faststart MP4 + constrained client → Direct (no skip attempt)', () => {
        expect(canByteRangeSkipOnClient('mp4', constrained, false)).toBe(false);
    });

    it('non-faststart MP4 + lenient client → skip attempt kept', () => {
        expect(canByteRangeSkipOnClient('mp4', lenient, false)).toBe(true);
    });

    it('faststart MP4 + constrained client → unaffected', () => {
        expect(canByteRangeSkipOnClient('mp4', constrained, true)).toBe(true);
    });

    it('unknown moov position (null) + constrained client → fail open, unaffected', () => {
        expect(canByteRangeSkipOnClient('mp4', constrained, null)).toBe(true);
        expect(canByteRangeSkipOnClient('mp4', constrained, undefined)).toBe(true);
    });

    it('MKV behavior is unchanged by the faststart flag', () => {
        expect(canByteRangeSkipOnClient('mkv', constrained, false)).toBe(false);
        expect(canByteRangeSkipOnClient('mkv', lenient, false)).toBe(true);
    });
});
