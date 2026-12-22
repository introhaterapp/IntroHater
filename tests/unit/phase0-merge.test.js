// Phase 0 WS4 — merge containment & Stremio chaining (SPEC-PHASE0.md).
// Covers: under MERGE_V2, segments merge only within the same label
// AND the same verified class; legacy fusion is unchanged with the
// flag off; the fragmented manifest generator splices two chained
// spans; the addon chain finder and manifest URL carry the second span.

jest.mock('axios');
jest.mock('../../src/repositories/skip.repository', () => ({
    ensureInit: jest.fn().mockResolvedValue(),
    findByFullId: jest.fn().mockResolvedValue(null),
    findBySeriesId: jest.fn().mockResolvedValue([]),
    getRecentSegments: jest.fn().mockResolvedValue([]),
    getContributorBreakdown: jest.fn().mockResolvedValue([]),
    getGlobalStats: jest.fn().mockResolvedValue([{ total: 0 }]),
    getPendingModeration: jest.fn().mockResolvedValue([]),
    addSegment: jest.fn().mockResolvedValue({}),
    updateSegments: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    findOne: jest.fn().mockResolvedValue(null),
    find: jest.fn().mockResolvedValue([])
}));
jest.mock('../../src/repositories/cache.repository', () => ({
    ensureInit: jest.fn().mockResolvedValue(),
    getCache: jest.fn().mockResolvedValue(null),
    getCacheEntry: jest.fn().mockResolvedValue(null),
    setCache: jest.fn().mockResolvedValue(),
    getCacheSync: jest.fn().mockReturnValue(null)
}));
jest.mock('../../src/services/ws-ticker', () => ({
    broadcast: jest.fn(),
    init: jest.fn(),
    getConnectionCount: jest.fn().mockReturnValue(0),
    close: jest.fn()
}));
jest.mock('../../src/services/catalog', () => ({
    registerShow: jest.fn().mockResolvedValue(),
    bakeShowSegments: jest.fn().mockResolvedValue(),
    getShowByImdbId: jest.fn().mockResolvedValue(null),
    fetchMetadata: jest.fn().mockResolvedValue(null)
}));
jest.mock('../../src/services/events', () => ({
    record: jest.fn(),
    recordFromRequest: jest.fn()
}));
jest.mock('../../src/services/install-tokens', () => ({
    validateToken: jest.fn().mockResolvedValue(null)
}));
jest.mock('../../src/middleware/debridAuth', () => ({
    parseConfig: jest.fn().mockReturnValue({}),
    getProvider: jest.fn().mockReturnValue(null)
}));

describe('Phase 0 WS4 — merge containment', () => {
    let skipService;
    let skipRepository;

    const loadService = () => {
        jest.resetModules();
        skipRepository = require('../../src/repositories/skip.repository');
        return require('../../src/services/skip-service');
    };

    const serveDoc = (segments) => {
        skipRepository.findByFullId.mockImplementation(async (id) =>
            id === 'tt0000001:1:1' ? { fullId: 'tt0000001:1:1', segments } : null);
    };

    beforeEach(() => {
        jest.clearAllMocks();
        process.env.MERGE_V2 = 'true';
    });

    afterEach(() => {
        delete process.env.MERGE_V2;
    });

    it('an adjacent recap+intro pair is served as two unfused segments', async () => {
        skipService = loadService();
        serveDoc([
            { start: 0, end: 60, label: 'Recap', verified: true },
            { start: 60, end: 150, label: 'Intro', verified: true }
        ]);
        const result = await skipService.getSegments('tt0000001:1:1');
        expect(result).toHaveLength(2);
        expect(result.map(s => [s.label, s.start, s.end])).toEqual([
            ['Recap', 0, 60],
            ['Intro', 60, 150]
        ]);
    });

    it('with the flag off the same pair fuses into one Intro (legacy)', async () => {
        delete process.env.MERGE_V2;
        skipService = loadService();
        serveDoc([
            { start: 0, end: 60, label: 'Recap', verified: true },
            { start: 60, end: 150, label: 'Intro', verified: true }
        ]);
        const result = await skipService.getSegments('tt0000001:1:1');
        expect(result).toHaveLength(1);
        expect(result[0].label).toBe('Intro');
        expect(result[0].start).toBe(0);
        expect(result[0].end).toBe(150);
    });

    it('an unverified segment no longer extends a verified one of the same label', async () => {
        skipService = loadService();
        serveDoc([
            { start: 60, end: 150, label: 'Intro', verified: true },
            { start: 100, end: 200, label: 'Intro', verified: false }
        ]);
        const result = await skipService.getSegments('tt0000001:1:1');
        expect(result).toHaveLength(2);
        const verified = result.find(s => s.verified);
        expect(verified.end).toBe(150);
    });

    it('same label, same class overlaps and touches still merge', async () => {
        skipService = loadService();
        serveDoc([
            { start: 60, end: 100, label: 'Intro', verified: true },
            { start: 100, end: 150, label: 'Intro', verified: true },
            { start: 140, end: 180, label: 'Intro', verified: true }
        ]);
        const result = await skipService.getSegments('tt0000001:1:1');
        expect(result).toHaveLength(1);
        expect(result[0].start).toBe(60);
        expect(result[0].end).toBe(180);
    });

    it('different labels never merge even when overlapping', async () => {
        skipService = loadService();
        serveDoc([
            { start: 60, end: 150, label: 'Intro', verified: true },
            { start: 120, end: 200, label: 'Credits', verified: true }
        ]);
        const result = await skipService.getSegments('tt0000001:1:1');
        expect(result).toHaveLength(2);
    });
});

describe('Phase 0 WS4 — fragmented manifest with two spans', () => {
    const hlsProxy = require('../../src/services/hls-proxy');

    // Parse the BYTERANGE coverage of a generated manifest.
    const coverage = (m3u8) => {
        const ranges = [];
        for (const m of m3u8.matchAll(/#EXT-X-BYTERANGE:(\d+)@(\d+)/g)) {
            ranges.push([parseInt(m[2], 10), parseInt(m[2], 10) + parseInt(m[1], 10)]);
        }
        return ranges;
    };
    const covered = (ranges, byte) => ranges.some(([a, b]) => byte >= a && byte < b);

    it('splices out both the recap and the intro ranges', () => {
        // 3600s at exactly 100,000 bytes/sec → probed offsets are exact.
        // (The fixed 5MB header segment is always served; assertions
        // target the ranges past it.)
        const m3u8 = hlsProxy.generateFragmentedManifest('http://video.mp4', 3600, 360_000_000, [
            { startTime: 0, endTime: 60, startOffset: 0, endOffset: 6_000_000 },
            { startTime: 60, endTime: 150, startOffset: 6_000_000, endOffset: 15_000_000 }
        ]);
        const ranges = coverage(m3u8);
        // The recap past the header and the intro are NOT served.
        expect(covered(ranges, 5_500_000)).toBe(false);
        expect(covered(ranges, 10_000_000)).toBe(false);
        // Content after the intro IS served, through EOF.
        expect(covered(ranges, 20_000_000)).toBe(true);
        const last = ranges[ranges.length - 1];
        expect(last[1]).toBe(360_000_000);
        expect((m3u8.match(/#EXT-X-DISCONTINUITY/g) || []).length).toBe(2);
    });

    it('a single span in an array behaves like the legacy object form', () => {
        const span = { startTime: 60, endTime: 150, startOffset: 6_000_000, endOffset: 15_000_000 };
        const asArray = hlsProxy.generateFragmentedManifest('http://video.mp4', 3600, 360_000_000, [span]);
        const asObject = hlsProxy.generateFragmentedManifest('http://video.mp4', 3600, 360_000_000, span);
        expect(asArray).toBe(asObject);
        const ranges = coverage(asArray);
        expect(covered(ranges, 3_000_000)).toBe(true);
        expect(covered(ranges, 10_000_000)).toBe(false);
    });
});

describe('Phase 0 WS4 — addon chaining', () => {
    const addon = require('../../src/routes/addon');
    const { buildHlsManifestUrl } = require('../../src/utils/client-detection');

    it('findChainSegment picks a recap ending where the intro begins', () => {
        const segments = [
            { videoId: 'tt0000001:1:1', label: 'Recap', start: 0, end: 60 },
            { videoId: 'tt0000001:1:1', label: 'Intro', start: 60, end: 150 }
        ];
        const intro = segments[1];
        expect(addon.findChainSegment(segments, intro)).toEqual(segments[0]);
    });

    it('findChainSegment returns null when no recap touches the intro', () => {
        const segments = [
            { videoId: 'tt0000001:1:1', label: 'Recap', start: 0, end: 45 },
            { videoId: 'tt0000001:1:1', label: 'Intro', start: 60, end: 150 }
        ];
        expect(addon.findChainSegment(segments, segments[1])).toBeNull();
    });

    it('buildStreamOutputs puts both spans in the manifest URL', () => {
        const outputs = addon.buildStreamOutputs(
            { url: 'http://stream.example/video.mkv', name: 'S', title: 'T' },
            { start: 60, end: 150 },
            { client: 'desktop', needsConstrainedPlayer: false },
            'https://introhater.com',
            'tt0000001:1:1',
            'rdkey123456',
            'realdebrid',
            { start: 0, end: 60 }
        );
        expect(outputs.length).toBeGreaterThan(0);
        expect(outputs[0].url).toContain('start=60');
        expect(outputs[0].url).toContain('end=150');
        expect(outputs[0].url).toContain('start2=0');
        expect(outputs[0].url).toContain('end2=60');
    });

    it('buildHlsManifestUrl omits the chain params when no chain is passed', () => {
        const url = buildHlsManifestUrl('https://introhater.com', {
            streamUrl: 'http://stream.example/video.mkv',
            id: 'tt0000001:1:1',
            skipStart: 60,
            skipEnd: 150
        });
        expect(url).toContain('start=60');
        expect(url).not.toContain('start2');
    });
});
