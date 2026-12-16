/**
 * Arch plan item 4 — HLS Interstitials experiment.
 *
 * The variant is reachable only via ?interstitials=1 at the route; these
 * tests cover the pure pieces: the manifest generator (DATERANGE shape,
 * resume-offset math, PDT anchoring, nothing excised from the primary)
 * and the interstitial asset (playlist + segment bytes).
 */
const hlsProxy = require('../../src/services/hls-proxy');
const {
    getInterstitialAssetSegment,
    buildInterstitialAssetPlaylist,
    ASSET_DURATION
} = require('../../src/services/interstitial-asset');

const ANCHOR = new Date('2026-12-16T06:00:00.000Z');
const ASSET_URL = 'https://introhater.com/hls/interstitial/asset.m3u8';

describe('generateInterstitialManifest', () => {
    it('emits one DATERANGE with the correct resume offset and PDT-anchored start', () => {
        const m3u8 = hlsProxy.generateInterstitialManifest(
            'http://video.mp4', 3600, 100_000_000,
            [{ start: 20, end: 50 }],
            ASSET_URL, ANCHOR
        );

        expect(m3u8).toContain('#EXT-X-VERSION:6');
        expect(m3u8).toContain('CLASS="com.apple.hls.interstitial"');
        // Intro 20s–50s: player resumes 30s after the interstitial point.
        expect(m3u8).toContain('X-RESUME-OFFSET=30.000');
        // START-DATE = anchor (PDT) + 20s.
        expect(m3u8).toContain('START-DATE="2026-12-16T06:00:20.000Z"');
        expect(m3u8).toContain(`X-ASSET-URI="${ASSET_URL}"`);
        expect(m3u8).toContain('#EXT-X-PROGRAM-DATE-TIME:2026-12-16T06:00:00.000Z');
        // Seek-back into the intro must stay possible.
        expect(m3u8).not.toContain('X-RESTRICT');
    });

    it('does NOT excise anything from the primary (no discontinuity, full-file range)', () => {
        const m3u8 = hlsProxy.generateInterstitialManifest(
            'http://video.mp4', 3600, 100_000_000,
            [{ start: 20, end: 50 }],
            ASSET_URL, ANCHOR
        );
        expect(m3u8).not.toContain('#EXT-X-DISCONTINUITY');
        expect(m3u8).toContain('#EXT-X-BYTERANGE:100000000@0');
        // Exactly one media segment: the whole file.
        const segments = [...m3u8.matchAll(/#EXT-X-BYTERANGE:/g)];
        expect(segments).toHaveLength(1);
    });

    it('supports multiple skip ranges with independent offsets', () => {
        const m3u8 = hlsProxy.generateInterstitialManifest(
            'http://video.mp4', 3600, 100_000_000,
            [{ start: 20, end: 50 }, { start: 3300, end: 3420 }],
            ASSET_URL, ANCHOR
        );
        const tags = [...m3u8.matchAll(/#EXT-X-DATERANGE:/g)];
        expect(tags).toHaveLength(2);
        expect(m3u8).toContain('X-RESUME-OFFSET=30.000');
        expect(m3u8).toContain('X-RESUME-OFFSET=120.000');
        expect(m3u8).toContain('START-DATE="2026-12-16T06:55:00.000Z"');
    });

    it('no skip ranges → plain wrapper, no DATERANGE', () => {
        const m3u8 = hlsProxy.generateInterstitialManifest(
            'http://video.mp4', 3600, 100_000_000, [], ASSET_URL, ANCHOR
        );
        expect(m3u8).not.toContain('#EXT-X-DATERANGE');
        expect(m3u8).toContain('#EXT-X-ENDLIST');
    });
});

describe('interstitial asset', () => {
    it('segment is a valid MPEG-TS buffer (sync byte 0x47, 188-byte aligned)', () => {
        const seg = getInterstitialAssetSegment();
        expect(Buffer.isBuffer(seg)).toBe(true);
        expect(seg.length).toBe(3008);
        expect(seg[0]).toBe(0x47);
        expect(seg.length % 188).toBe(0);
    });

    it('asset playlist references the segment with the real duration', () => {
        const playlist = buildInterstitialAssetPlaylist('https://introhater.com/hls/interstitial/segment.ts');
        expect(playlist).toContain(`#EXTINF:${ASSET_DURATION.toFixed(3)},`);
        expect(playlist).toContain('https://introhater.com/hls/interstitial/segment.ts');
        expect(playlist).toContain('#EXT-X-ENDLIST');
    });
});
