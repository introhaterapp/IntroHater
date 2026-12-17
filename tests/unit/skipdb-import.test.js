jest.mock('axios');

jest.mock('../../src/repositories/skip.repository', () => ({
    ensureInit: jest.fn().mockResolvedValue(),
    findOne: jest.fn().mockResolvedValue(null),
    addSegment: jest.fn().mockResolvedValue({}),
    findByFullId: jest.fn().mockResolvedValue(null),
    findBySeriesId: jest.fn().mockResolvedValue([]),
    updateSegments: jest.fn().mockResolvedValue({}),
    aggregate: jest.fn().mockResolvedValue([])
}));

jest.mock('../../src/repositories/cache.repository', () => ({
    ensureInit: jest.fn().mockResolvedValue(),
    getCache: jest.fn().mockResolvedValue(null),
    setCache: jest.fn().mockResolvedValue()
}));

jest.mock('../../src/services/catalog', () => ({
    registerShow: jest.fn().mockResolvedValue(),
    getShowByImdbId: jest.fn().mockResolvedValue(null)
}));

jest.mock('../../src/services/skip-service', () => ({
    getSegments: jest.fn().mockResolvedValue([]),
    addSkipSegment: jest.fn().mockResolvedValue(null)
}));

const indexer = require('../../src/services/indexer');
const { mapSkipDBSegment, createDumpObjectParser, isDuplicateSegment } = indexer;

const baseSeg = {
    id: 2,
    imdb_id: 'tt1869454',
    media_type: 'series',
    season: 1,
    episode: 2,
    segment_type: 'intro',
    status: 'approved',
    start_ms: 395000,
    end_ms: 481000,
    duration_ms: 3555000,
    updated_at: '2026-06-25T23:05:13.043Z'
};

describe('mapSkipDBSegment', () => {
    it('maps an approved intro, converting ms to rounded seconds', () => {
        const out = mapSkipDBSegment(baseSeg);
        expect(out).toEqual({
            ok: true,
            fullId: 'tt1869454:1:2',
            start: 395,
            end: 481,
            label: 'Intro',
            updatedAt: '2026-06-25T23:05:13.043Z'
        });
    });

    it('maps every segment type to the shared label vocabulary', () => {
        expect(mapSkipDBSegment({ ...baseSeg, segment_type: 'outro' }).label).toBe('Outro');
        expect(mapSkipDBSegment({ ...baseSeg, segment_type: 'recap' }).label).toBe('Recap');
        expect(mapSkipDBSegment({ ...baseSeg, segment_type: 'preview' }).label).toBe('Preview');
    });

    it('rounds fractional milliseconds like the other importers', () => {
        const out = mapSkipDBSegment({ ...baseSeg, start_ms: 100499, end_ms: 200500 });
        expect(out.start).toBe(100);
        expect(out.end).toBe(201);
    });

    it('allows season 0 (specials)', () => {
        const out = mapSkipDBSegment({ ...baseSeg, season: 0, episode: 1 });
        expect(out.ok).toBe(true);
        expect(out.fullId).toBe('tt1869454:0:1');
    });

    it('rejects unapproved segments', () => {
        expect(mapSkipDBSegment({ ...baseSeg, status: 'pending' })).toEqual({ ok: false, reason: 'unapproved' });
        expect(mapSkipDBSegment({ ...baseSeg, status: 'rejected' })).toEqual({ ok: false, reason: 'unapproved' });
    });

    it('rejects movies (episode-keyed store)', () => {
        expect(mapSkipDBSegment({ ...baseSeg, media_type: 'movie', season: null, episode: null }))
            .toEqual({ ok: false, reason: 'not-series' });
    });

    it('rejects a null end instead of inventing one', () => {
        expect(mapSkipDBSegment({ ...baseSeg, end_ms: null })).toEqual({ ok: false, reason: 'null-end' });
    });

    it('rejects times that collapse after rounding', () => {
        expect(mapSkipDBSegment({ ...baseSeg, start_ms: 1000, end_ms: 1499 }))
            .toEqual({ ok: false, reason: 'bad-times' });
    });

    it('rejects bad ids, unknown types and non-objects', () => {
        expect(mapSkipDBSegment({ ...baseSeg, imdb_id: 'nm123' }).reason).toBe('bad-id');
        expect(mapSkipDBSegment({ ...baseSeg, segment_type: 'midroll' }).reason).toBe('unknown-type');
        expect(mapSkipDBSegment(null).reason).toBe('bad-record');
        expect(mapSkipDBSegment({ ...baseSeg, season: null }).reason).toBe('bad-episode');
    });
});

describe('isDuplicateSegment', () => {
    it('matches the addSkipSegment rule: both ends within one second', () => {
        const existing = [{ start: 100, end: 200 }];
        expect(isDuplicateSegment(existing, 100.5, 199.4)).toBe(true);
        expect(isDuplicateSegment(existing, 100.5, 205)).toBe(false);
        expect(isDuplicateSegment(existing, 95, 199.4)).toBe(false);
        expect(isDuplicateSegment([], 100, 200)).toBe(false);
        expect(isDuplicateSegment(null, 100, 200)).toBe(false);
    });
});

describe('createDumpObjectParser', () => {
    const dump = JSON.stringify({
        license: 'ODbL 1.0',
        generated_at: '2026-12-16T16:03:06.270Z',
        count: 2,
        segments: [
            { id: 1, imdb_id: 'tt0000001', note: 'braces } and { inside a string' },
            { id: 2, imdb_id: 'tt0000002', note: 'escaped " quote' }
        ]
    });

    it('extracts every segment object and the generated_at stamp', () => {
        const got = [];
        const parser = createDumpObjectParser(o => got.push(o));
        parser.feed(dump);
        expect(parser.generatedAt).toBe('2026-12-16T16:03:06.270Z');
        expect(got.map(o => o.id)).toEqual([1, 2]);
        expect(parser.parseErrors).toBe(0);
    });

    it('survives chunk boundaries anywhere, including inside strings', () => {
        const got = [];
        const parser = createDumpObjectParser(o => got.push(o));
        for (let i = 0; i < dump.length; i += 7) {
            parser.feed(dump.slice(i, i + 7));
        }
        expect(got.map(o => o.id)).toEqual([1, 2]);
        expect(got[0].note).toContain('braces } and { inside');
        expect(got[1].note).toBe('escaped " quote');
        expect(parser.parseErrors).toBe(0);
    });

    it('counts a malformed object and keeps going', () => {
        const got = [];
        const parser = createDumpObjectParser(o => got.push(o));
        parser.feed('{"generated_at":"2026-01-01T00:00:00Z","segments":[{invalid json},{"id":9}]}');
        expect(got.map(o => o.id)).toEqual([9]);
        expect(parser.parseErrors).toBe(1);
        expect(parser.generatedAt).toBe('2026-01-01T00:00:00Z');
    });
});

describe('fetchSkipDBDumpGeneratedAt', () => {
    const { Readable } = require('stream');
    const { fetchSkipDBDumpGeneratedAt } = indexer;
    const fakeGet = (chunks) => async () => ({ data: Readable.from(chunks.map(c => Buffer.from(c))) });

    it('extracts generated_at from the head and stops early', async () => {
        const stream = Readable.from([Buffer.from('{"generated_at":"2026-12-16T16:03:06.270Z","segments":[{"id":1}')]);
        const out = await fetchSkipDBDumpGeneratedAt('https://example.invalid/dump', async () => ({ data: stream }));
        expect(out).toBe('2026-12-16T16:03:06.270Z');
        expect(stream.destroyed).toBe(true);
    });

    it('survives generated_at split across chunks', async () => {
        const out = await fetchSkipDBDumpGeneratedAt('https://example.invalid/dump',
            fakeGet(['{"generated', '_at":"2026-12', '-16T16:03:06.270Z","segments":[]}']));
        expect(out).toBe('2026-12-16T16:03:06.270Z');
    });

    it('returns null when the head has no generated_at within 64 KB', async () => {
        const big = '{"segments":[' + 'x'.repeat(70000);
        const out = await fetchSkipDBDumpGeneratedAt('https://example.invalid/dump', fakeGet([big]));
        expect(out).toBeNull();
    });

    it('returns null when the stream errors', async () => {
        const stream = new Readable({ read() { this.destroy(new Error('boom')); } });
        const out = await fetchSkipDBDumpGeneratedAt('https://example.invalid/dump', async () => ({ data: stream }));
        expect(out).toBeNull();
    });
});

describe('resolveSkipDBDumpUrl', () => {
    const { resolveSkipDBDumpUrl } = indexer;

    it('returns the download URL of the dump asset from the latest release', async () => {
        const fakeGet = async () => ({
            data: {
                assets: [
                    { name: 'checksums.txt', browser_download_url: 'https://example.invalid/checksums' },
                    { name: 'skipdb-dump.json', browser_download_url: 'https://example.invalid/skipdb-dump.json' }
                ]
            }
        });
        const out = await resolveSkipDBDumpUrl(fakeGet);
        expect(out).toBe('https://example.invalid/skipdb-dump.json');
    });

    it('returns null when the release has no dump asset', async () => {
        const fakeGet = async () => ({ data: { assets: [{ name: 'other.json', browser_download_url: 'https://example.invalid/x' }] } });
        const out = await resolveSkipDBDumpUrl(fakeGet);
        expect(out).toBeNull();
    });

    it('returns null when the releases API call fails', async () => {
        const fakeGet = async () => { throw new Error('boom'); };
        const out = await resolveSkipDBDumpUrl(fakeGet);
        expect(out).toBeNull();
    });
});
