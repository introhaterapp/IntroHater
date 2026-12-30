process.env.TOKEN_SECRET = '<MASKED_SECRET_001>';

const mockEventsCollection = {
    insertMany: jest.fn(async () => ({})),
    createIndex: jest.fn(async () => ({})),
    find: jest.fn(() => ({ toArray: async () => [] })),
    updateOne: jest.fn(async () => ({}))
};
const mockRollupCollection = {
    updateOne: jest.fn(async () => ({})),
    find: jest.fn(() => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) }))
};
const mockCountersCollection = {
    updateOne: jest.fn(async () => ({})),
    find: jest.fn(() => ({ toArray: async () => [] }))
};
const mockCollections = {
    events: mockEventsCollection,
    dailyEventStats: mockRollupCollection,
    dailyEventCounters: mockCountersCollection
};

jest.mock('../../src/services/mongodb', () => ({
    getCollection: jest.fn(async (name) => mockCollections[name] || null)
}));

jest.mock('../../src/config/upstream', () => {
    const actual = jest.requireActual('../../src/config/upstream');
    return {
        ...actual,
        SOURCE_TAXONOMY: ['alpha-source', 'gamma-source', 'auto-import', 'beta-source', 'omega-source', 'sigma-source', 'community', 'device', 'api'],
        AUTOMATED_SOURCES: ['omega-source', 'importer', 'fallback', 'chapter', 'chapter-bot', 'sigma-source', 'dump', 'alpha-source'],
        TRUSTED_SOURCES: ['alpha-source', 'gamma-source', 'auto-import', 'beta-source', 'omega-source', 'sigma-source']
    };
});
const events = require('../../src/services/events');
const visitorCounts = require('../../src/services/visitor-counts');
const { hstDateKey } = require('../../src/services/daily-stats');

function fakeReq(overrides = {}) {
    return {
        ip: '203.0.113.7',
        headers: { 'user-agent': 'curl/8.0' },
        ...overrides
    };
}

async function drainAndCollect() {
    await events.flush();
    const docs = [];
    for (const call of mockEventsCollection.insertMany.mock.calls) docs.push(...call[0]);
    return docs;
}

beforeEach(async () => {
    await events.flush();
    jest.clearAllMocks();
});

describe('events parseUserAgent', () => {
    it('extracts coarse family + version and nothing else', () => {
        expect(events.parseUserAgent('Jellyfin/10.10.7')).toEqual({ family: 'jellyfin', version: '10.10' });
        expect(events.parseUserAgent('Kodi/21.2 (Linux)')).toEqual({ family: 'kodi', version: '21.2' });
        expect(events.parseUserAgent('mpv/0.39.0')).toEqual({ family: 'mpv', version: '0.39' });
        expect(events.parseUserAgent('Mozilla/5.0 Chrome/120.0.1.2 Safari/537.36')).toEqual({ family: 'web', version: '120.0' });
        expect(events.parseUserAgent('totally-unknown-agent')).toEqual({ family: 'unknown', version: null });
        expect(events.parseUserAgent('')).toEqual({ family: 'unknown', version: null });
    });
});

describe('events clientFor / authModeFor', () => {
    it('prefers the first-party client header, then extension origin, then UA', () => {
        expect(events.clientFor(fakeReq({ headers: { 'x-ih-client': 'jellyfin', 'user-agent': 'curl/8.0' } }), '/api/v1/segments')).toBe('jellyfin');
        expect(events.clientFor(fakeReq({ headers: { origin: 'chrome-extension://abc', 'user-agent': 'Mozilla/5.0 Chrome/120.0' } }), '/api/v1/events')).toBe('extension');
        expect(events.clientFor(fakeReq({ headers: { 'user-agent': 'Jellyfin/10.10.7' } }), '/api/v1/segments')).toBe('jellyfin');
        expect(events.clientFor(fakeReq(), '/eyJmb28ifQ/stream/series/tt0903747:1:1.json')).toBe('stremio');
        expect(events.clientFor(fakeReq(), '/api/v1/segments')).toBe('api-direct');
    });

    it('classifies auth modes without exposing the key', () => {
        expect(events.authModeFor(fakeReq({ apiKey: { _id: 'real123' } }))).toBe('key');
        expect(events.authModeFor(fakeReq({ apiKey: { _id: 'public_key_extension' } }))).toBe('public-key');
        expect(events.authModeFor(fakeReq({ apiKey: { _id: null, isPublicAnonymous: true } }))).toBe('anonymous');
        expect(events.authModeFor(fakeReq({ userId: 'rd:someone' }))).toBe('debrid');
        expect(events.authModeFor(fakeReq({ headers: { 'x-device-id': 'dev_abc' } }))).toBe('device');
        expect(events.authModeFor(fakeReq())).toBe('keyless');
    });
});

describe('events sanitizeEvent', () => {
    it('keeps only whitelisted fields — never ip, userAgent, or keys', () => {
        const doc = events.sanitizeEvent({
            type: 'lookup',
            videoId: 'tt0903747:1:1',
            client: 'jellyfin',
            hit: true,
            ip: '203.0.113.7',
            userAgent: 'Jellyfin/10.10.7 (full raw string)',
            apiKey: 'secret-key-value',
            headers: { authorization: 'Bearer x' },
            config: 'eyJmb28ifQ'
        });
        expect(doc).not.toBeNull();
        expect(doc.videoId).toBe('tt0903747:1:1');
        expect(doc.hit).toBe(true);
        const serialized = JSON.stringify(doc);
        expect(serialized).not.toContain('203.0.113.7');
        expect(serialized).not.toContain('secret-key-value');
        expect(serialized).not.toContain('full raw string');
        expect(serialized).not.toContain('eyJmb28ifQ');
    });

    it('rejects unknown types and invalid shapes', () => {
        expect(events.sanitizeEvent({ type: 'nope' })).toBeNull();
        expect(events.sanitizeEvent(null)).toBeNull();
        expect(events.sanitizeEvent({ type: 'lookup', videoId: 'bad id with spaces!' }).videoId).toBeUndefined();
        expect(events.sanitizeEvent({ type: 'skip', durationSec: -5 }).durationSec).toBeUndefined();
        expect(events.sanitizeEvent({ type: 'skip', durationSec: 92.567 }).durationSec).toBe(92.57);
        expect(events.sanitizeEvent({ type: 'lookup', status: 42 }).status).toBeUndefined();
    });

    it('only stores a query on search events', () => {
        expect(events.sanitizeEvent({ type: 'search', query: 'breaking bad', results: 3 }).query).toBe('breaking bad');
        expect(events.sanitizeEvent({ type: 'lookup', query: 'breaking bad' }).query).toBeUndefined();
    });

    it('stores whitelisted sources on lookup hits only — never on misses or other types', () => {
        const hit = events.sanitizeEvent({ type: 'lookup', hit: true, sources: ['omega-source', 'alpha-source', 'omega-source'] });
        expect(hit.sources).toEqual(['alpha-source', 'omega-source']);
        // A miss carries no sources field, even if a caller passes one.
        expect(events.sanitizeEvent({ type: 'lookup', hit: false, sources: ['alpha-source'] }).sources).toBeUndefined();
        expect(events.sanitizeEvent({ type: 'lookup', sources: ['alpha-source'] }).sources).toBeUndefined();
        // Other event types never carry it.
        expect(events.sanitizeEvent({ type: 'skip', sources: ['alpha-source'] }).sources).toBeUndefined();
        // Values outside the source-tag whitelist are dropped, so a
        // contributor identity can never land in the collection here.
        expect(events.sanitizeEvent({ type: 'lookup', hit: true, sources: ['rd:some-user', 'dev:0123abcd'] }).sources).toBeUndefined();
        expect(events.sanitizeEvent({ type: 'lookup', hit: true, sources: ['sigma-source', 'rd:some-user'] }).sources).toEqual(['sigma-source']);
        expect(events.sanitizeEvent({ type: 'lookup', hit: true, sources: [] }).sources).toBeUndefined();
    });
});

describe('events sourcesForSegments', () => {
    it('returns the distinct sorted source tags of the segments served', () => {
        const segments = [
            { start: 0, end: 90, label: 'Intro', source: 'omega-source' },
            { start: 2500, end: 2580, label: 'Credits', source: 'alpha-source' },
            { start: 100, end: 130, label: 'Recap', source: 'omega-source' }
        ];
        expect(events.sourcesForSegments(segments)).toEqual(['alpha-source', 'omega-source']);
    });

    it('buckets contributor identities and missing sources as community', () => {
        expect(events.sourcesForSegments([{ source: 'rd:some-user' }])).toEqual(['community']);
        expect(events.sourcesForSegments([{ source: 'dev:0123abcd' }])).toEqual(['community']);
        expect(events.sourcesForSegments([{ start: 0, end: 10 }])).toEqual(['community']);
        expect(events.sourcesForSegments([{ source: 'sigma-source' }, { source: 'someuser' }])).toEqual(['community', 'sigma-source']);
    });

    it('returns an empty array when nothing was served', () => {
        expect(events.sourcesForSegments([])).toEqual([]);
        expect(events.sourcesForSegments(null)).toEqual([]);
        expect(events.sourcesForSegments(undefined)).toEqual([]);
    });
});

describe('events record + flush', () => {
    it('stores lookup hit and miss events with a daily visitor hash and no raw identifiers', async () => {
        const req = fakeReq();
        events.recordFromRequest({ type: 'lookup', videoId: 'tt0903747:1:1', endpoint: '/api/v1/segments', hit: true, status: 200, responseTimeMs: 12 }, req, '/api/v1/segments');
        events.recordFromRequest({ type: 'lookup', videoId: 'tt9999999:2:5', endpoint: '/api/v1/segments', hit: false, status: 200, responseTimeMs: 9 }, req, '/api/v1/segments');

        const docs = await drainAndCollect();
        expect(docs).toHaveLength(2);
        expect(docs[0]).toMatchObject({ type: 'lookup', videoId: 'tt0903747:1:1', hit: true, client: 'api-direct', auth: 'keyless', keyed: false });
        expect(docs[1]).toMatchObject({ type: 'lookup', videoId: 'tt9999999:2:5', hit: false });

        const expectedVisitor = visitorCounts.visitorHash('ip:203.0.113.7|ua:curl/8.0', hstDateKey());
        expect(docs[0].visitor).toBe(expectedVisitor);
        const serialized = JSON.stringify(docs);
        expect(serialized).not.toContain('203.0.113.7');
        expect(serialized).not.toContain('curl/8.0');
    });

    it('records sources on a lookup hit and none on a miss', async () => {
        const req = fakeReq();
        events.recordFromRequest({
            type: 'lookup', videoId: 'tt0903747:1:1', endpoint: '/api/v1/segments', hit: true, status: 200,
            sources: events.sourcesForSegments([
                { source: 'omega-source' }, { source: 'alpha-source' }, { source: 'omega-source' }, { source: 'rd:some-user' }
            ])
        }, req, '/api/v1/segments');
        events.recordFromRequest({
            type: 'lookup', videoId: 'tt9999999:2:5', endpoint: '/api/v1/segments', hit: false, status: 200,
            sources: events.sourcesForSegments([])
        }, req, '/api/v1/segments');

        const docs = await drainAndCollect();
        expect(docs).toHaveLength(2);
        expect(docs[0].sources).toEqual(['alpha-source', 'community', 'omega-source']);
        expect(docs[1].hit).toBe(false);
        expect(docs[1].sources).toBeUndefined();
    });

    it('never throws when the database write fails', async () => {
        mockEventsCollection.insertMany.mockRejectedValueOnce(new Error('mongo down'));
        expect(() => events.record({ type: 'play', videoId: 'tt0903747' })).not.toThrow();
        await expect(events.flush()).resolves.toBeUndefined();
    });

    it('drops invalid events silently', async () => {
        events.record({ type: 'bogus', videoId: 'tt0903747' });
        events.record(null);
        const docs = await drainAndCollect();
        expect(docs).toHaveLength(0);
    });
});

describe('events summarizeDay', () => {
    it('computes totals, hit rate, per-client splits, top misses, and error buckets', () => {
        const day = [
            { type: 'lookup', videoId: 'tt1:1:1', client: 'stremio', hit: true, sources: ['omega-source', 'alpha-source'] },
            { type: 'lookup', videoId: 'tt2:1:1', client: 'stremio', hit: false },
            { type: 'lookup', videoId: 'tt2:1:1', client: 'jellyfin', hit: false },
            { type: 'lookup', videoId: 'tt3:1:1', client: 'jellyfin', hit: false },
            { type: 'skip', client: 'stremio', durationSec: 90 },
            { type: 'skip', client: 'stremio', durationSec: 30.5 },
            { type: 'play', client: 'stremio' },
            { type: 'submit', client: 'extension' },
            { type: 'vote', client: 'stremio' },
            { type: 'configure', client: 'stremio' },
            { type: 'search', client: 'web' },
            { type: 'account', client: 'web' },
            { type: 'error', endpoint: '/api/v1/segments', status: 500 },
            { type: 'error', endpoint: '/api/v1/segments', status: 500 },
            { type: 'error', endpoint: '/api/search', status: 429 }
        ];
        const s = events.summarizeDay(day, '2026-12-20');
        expect(s.lookups).toBe(4);
        expect(s.lookupHits).toBe(1);
        expect(s.lookupMisses).toBe(3);
        expect(s.hitRate).toBe(0.25);
        expect(s.skips).toBe(2);
        expect(s.skipSeconds).toBe(120.5);
        expect(s.plays).toBe(1);
        expect(s.submits).toBe(1);
        expect(s.searches).toBe(1);
        expect(s.accounts).toBe(1);
        expect(s.errors).toBe(3);
        expect(s.topMisses).toEqual([
            { videoId: 'tt2:1:1', misses: 2 },
            { videoId: 'tt3:1:1', misses: 1 }
        ]);
        expect(s.byClient.stremio).toEqual({ lookups: 2, hits: 1, misses: 1, skips: 2, plays: 1 });
        // One credit per source per lookup served; misses credit none.
        expect(s.bySource).toEqual({ 'alpha-source': 1, 'omega-source': 1 });
        expect(s.errorsByEndpoint).toEqual([
            { endpoint: '/api/v1/segments', status: 500, count: 2 },
            { endpoint: '/api/search', status: 429, count: 1 }
        ]);
    });

    it('accumulates per-source served counts across the day', () => {
        const day = [
            { type: 'lookup', videoId: 'tt1:1:1', client: 'stremio', hit: true, sources: ['omega-source'] },
            { type: 'lookup', videoId: 'tt2:1:1', client: 'jellyfin', hit: true, sources: ['omega-source', 'sigma-source'] },
            { type: 'lookup', videoId: 'tt3:1:1', client: 'jellyfin', hit: true, sources: ['community'] },
            { type: 'lookup', videoId: 'tt4:1:1', client: 'jellyfin', hit: true },
            { type: 'lookup', videoId: 'tt5:1:1', client: 'jellyfin', hit: false }
        ];
        const s = events.summarizeDay(day, '2026-12-20');
        expect(s.bySource).toEqual({ 'omega-source': 2, 'sigma-source': 1, community: 1 });
    });
});

describe('events rollupDay + path normalization', () => {
    it('normalizes dynamic path segments for error aggregation', () => {
        expect(events.normalizeEndpointPath('/api/v1/segments/tt0903747:1:1')).toBe('/api/v1/segments/:id');
        expect(events.normalizeEndpointPath('/api/keys/507f1f77bcf86cd799439011')).toBe('/api/keys/:id');
        expect(events.normalizeEndpointPath('/api/stats')).toBe('/api/stats');
    });

    it('rolls a day of raw events into dailyEventStats', async () => {
        mockEventsCollection.find.mockReturnValueOnce({
            toArray: async () => ([
                { type: 'lookup', videoId: 'tt2:1:1', client: 'stremio', hit: false },
                { type: 'lookup', videoId: 'tt2:1:1', client: 'stremio', hit: false }
            ])
        });
        const summary = await events.rollupDay('2026-12-20');
        expect(summary.lookupMisses).toBe(2);
        expect(summary.topMisses).toEqual([{ videoId: 'tt2:1:1', misses: 2 }]);
        expect(mockRollupCollection.updateOne).toHaveBeenCalledWith(
            { date: '2026-12-20' },
            expect.objectContaining({ $set: expect.objectContaining({ date: '2026-12-20', lookupMisses: 2 }) }),
            { upsert: true }
        );
    });
});

describe('events 429 handling (arm115)', () => {
    it('counts 429 error events instead of storing them raw', async () => {
        events.record({ type: 'error', endpoint: '/api/v1/segments/:id', status: 429 });
        events.record({ type: 'error', endpoint: '/api/v1/segments/:id', status: 429 });
        events.record({ type: 'error', endpoint: '/api/search', status: 429 });
        events.record({ type: 'error', endpoint: '/api/v1/segments/:id', status: 404 });

        const docs = await drainAndCollect();
        // Only the genuine 404 lands as a raw row.
        expect(docs).toHaveLength(1);
        expect(docs[0]).toMatchObject({ type: 'error', status: 404 });

        const today = hstDateKey();
        expect(mockCountersCollection.updateOne).toHaveBeenCalledTimes(2);
        expect(mockCountersCollection.updateOne).toHaveBeenCalledWith(
            { _id: `${today}|/api/v1/segments/:id` },
            { $inc: { count: 2 }, $setOnInsert: { date: today, endpoint: '/api/v1/segments/:id', status: 429 } },
            { upsert: true }
        );
        expect(mockCountersCollection.updateOne).toHaveBeenCalledWith(
            { _id: `${today}|/api/search` },
            { $inc: { count: 1 }, $setOnInsert: { date: today, endpoint: '/api/search', status: 429 } },
            { upsert: true }
        );
        expect(events._rateLimitTally().size).toBe(0);
    });

    it('merges counted 429s into the day rollup as if they were raw rows', async () => {
        mockEventsCollection.find.mockReturnValueOnce({
            toArray: async () => ([
                { type: 'error', endpoint: '/api/v1/segments/:id', status: 500 }
            ])
        });
        mockCountersCollection.find.mockReturnValueOnce({
            toArray: async () => ([
                { date: '2026-12-20', endpoint: '/api/v1/segments/:id', status: 429, count: 41 },
                { date: '2026-12-20', endpoint: '/api/search', status: 429, count: 3 }
            ])
        });
        const summary = await events.rollupDay('2026-12-20');
        expect(summary.errors).toBe(45);
        expect(summary.errorsByEndpoint).toEqual([
            { endpoint: '/api/v1/segments/:id', status: 429, count: 41 },
            { endpoint: '/api/search', status: 429, count: 3 },
            { endpoint: '/api/v1/segments/:id', status: 500, count: 1 }
        ]);
    });

    it('ensures the 7-day TTL index and not the retired indexes', async () => {
        let fresh;
        jest.isolateModules(() => { fresh = require('../../src/services/events'); });
        fresh.record({ type: 'play', videoId: 'tt0903747' });
        await fresh.flush();
        expect(mockEventsCollection.createIndex).toHaveBeenCalledWith(
            { ts: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 }
        );
        const specs = mockEventsCollection.createIndex.mock.calls.map(c => JSON.stringify(c[0]));
        expect(specs).not.toContain(JSON.stringify({ visitor: 1, ts: -1 }));
        expect(specs).not.toContain(JSON.stringify({ ts: -1 }));
    });
});
