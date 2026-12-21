const hlsProxy = require('../../src/services/hls-proxy');
const axios = require('axios');
const child_process = require('child_process');
const cacheService = require('../../src/services/cache-service');
const { EventEmitter } = require('events');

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

describe('HLS Proxy', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        cacheService._probeCache.clear();
    });

    describe('generateSmartManifest', () => {
        it('should generate a valid spliced m3u8 playlist with discontinuity', () => {
            const m3u8 = hlsProxy.generateSmartManifest('http://video.mp4', 3600, 1000, 5000);

            expect(m3u8).toContain('#EXT-X-TARGETDURATION:3600');
            expect(m3u8).toContain('#EXT-X-BYTERANGE:5000000@0');
            expect(m3u8).toContain('#EXT-X-DISCONTINUITY');
            expect(m3u8).toContain('#EXT-X-BYTERANGE:4000@1000');
            expect(m3u8).toContain('http://video.mp4');
        });
    });

    describe('generateFragmentedManifest (VBR anchoring)', () => {
        function byteRanges(m3u8) {
            return [...m3u8.matchAll(/#EXT-X-BYTERANGE:(\d+)@(\d+)/g)]
                .map(m => ({ len: Number(m[1]), off: Number(m[2]) }));
        }

        it('lands both skip boundaries exactly on the probed offsets', () => {
            // 1-hour file, 100 MB; intro probed at bytes 8,000,000–20,000,000
            // for a 60s–150s skip. Whole-file average bitrate would put the
            // 60s boundary at ~1.67 MB/s * 60 = ~100 MB — nowhere near the
            // probed offset — so exact anchoring proves the local-bitrate fix.
            const m3u8 = hlsProxy.generateFragmentedManifest('http://video.mp4', 3600, 100_000_000, {
                startTime: 60,
                endTime: 150,
                startOffset: 8_000_000,
                endOffset: 20_000_000
            });
            const ranges = byteRanges(m3u8);

            expect(m3u8).toContain('#EXT-X-DISCONTINUITY');
            // A pre-skip segment ends exactly at the probed start offset.
            expect(ranges.some(r => r.off + r.len === 8_000_000)).toBe(true);
            // The first post-skip segment starts exactly at the probed end offset.
            expect(ranges.some(r => r.off === 20_000_000)).toBe(true);
            // No segment covers bytes inside the skip region.
            expect(ranges.every(r => r.off + r.len <= 8_000_000 || r.off >= 20_000_000)).toBe(true);
            // The tail still ends at EOF.
            const last = ranges[ranges.length - 1];
            expect(last.off + last.len).toBe(100_000_000);
        });

        it('still produces a plain manifest without skip points', () => {
            const m3u8 = hlsProxy.generateFragmentedManifest('http://video.mp4', 600, 10_000_000, null);
            expect(m3u8).toContain('#EXTM3U');
            expect(m3u8).toContain('#EXT-X-ENDLIST');
            expect(m3u8).not.toContain('#EXT-X-DISCONTINUITY');
        });
    });

    describe('getStreamDetails (Mocked Axios)', () => {
        it('should return final URL and content length on success', async () => {
            axios.head.mockResolvedValue({
                request: { res: { responseUrl: 'http://final.mp4' } },
                headers: { 'content-length': '123456' }
            });

            const details = await hlsProxy.getStreamDetails('http://orig.mp4');
            expect(details).toEqual({ finalUrl: 'http://final.mp4', contentLength: 123456, duration: null, faststart: null });
        });

        it('should gracefully handle 404s/network errors', async () => {
            axios.head.mockRejectedValue(new Error('Network Error'));

            const details = await hlsProxy.getStreamDetails('http://orig.mp4');

            expect(details).toEqual({ finalUrl: 'http://orig.mp4', contentLength: null, duration: null, faststart: null });
        });
    });

    describe('getChapters (Mocked FFprobe)', () => {
        it('should return chapters list on success', async () => {
            const mockProc = new EventEmitter();
            mockProc.stdout = new EventEmitter();
            mockProc.stderr = new EventEmitter();
            child_process.spawn.mockReturnValue(mockProc);

            const promise = hlsProxy.getChapters('http://vid.mp4');


            const mockOutput = JSON.stringify({
                chapters: [
                    { start_time: "0.0", end_time: "90.0", tags: { title: "Intro" } },
                    { start_time: "90.0", end_time: "1200.0", tags: { title: "Episode" } }
                ]
            });

            setTimeout(() => {
                mockProc.stdout.emit('data', mockOutput);
                mockProc.emit('close', 0);
            }, 10);

            const result = await promise;
            expect(result).toHaveLength(2);
            expect(result[0]).toEqual({ startTime: 0, endTime: 90, title: "Intro" });
        });

        it('should return empty list if ffprobe errors', async () => {
            const mockProc = new EventEmitter();
            mockProc.stdout = new EventEmitter();
            mockProc.stderr = new EventEmitter();
            child_process.spawn.mockReturnValue(mockProc);

            const promise = hlsProxy.getChapters('http://vid.mp4');

            setTimeout(() => {
                mockProc.emit('close', 1);
            }, 10);

            const result = await promise;
            expect(result).toEqual([]);
        });
    });
});
