// Harvest guard: blocks API keys whose lookups are a one-pass catalog
// sweep (almost every call a new show, shows never re-queried), while
// leaving repeat-heavy service integrations alone. MongoDB is mocked
// to fail so persistence paths exercise their error handling; the
// in-memory core under test never depends on it.
jest.mock('../../src/services/mongodb', () => ({
    getCollection: jest.fn(async () => { throw new Error('no db in tests'); })
}));

const guard = require('../../src/services/harvest-guard');

const url = show => `/api/v1/segments/${show}:1:1`;

function feed(keyId, shows) {
    for (const s of shows) guard.observe(keyId, url(s));
}

beforeEach(() => {
    guard._state.clear();
    guard._blocked.clear();
});

describe('extractShowId', () => {
    it('pulls the IMDb id out of plain and episode paths', () => {
        expect(guard.extractShowId('/api/v1/segments/tt0212671')).toBe('tt0212671');
        expect(guard.extractShowId('/api/v1/segments/tt0212671:4:7')).toBe('tt0212671');
        expect(guard.extractShowId('/api/segments/tt0212671:4:7?x=1')).toBe('tt0212671');
    });

    it('decodes URL-encoded episode paths (the harvester shape)', () => {
        expect(guard.extractShowId('/api/v1/segments/tt0212671%3A1%3A1')).toBe('tt0212671');
    });

    it('handles prefixed ids and ignores non-lookup paths', () => {
        expect(guard.extractShowId('/api/v1/segments/kitsu:123:4')).toBe('kitsu:123');
        expect(guard.extractShowId('/api/v1/stats')).toBeNull();
        expect(guard.extractShowId('/api/v1/segments/None')).toBeNull();
        expect(guard.extractShowId(null)).toBeNull();
    });
});

describe('pattern detection', () => {
    it('blocks a one-pass sweep once it passes the volume floor', () => {
        const shows = Array.from({ length: 1000 }, (_, i) => 'tt' + String(1000000 + i));
        feed('sweeper', shows);
        expect(guard.isBlocked('sweeper')).toBe(true);
        const st = guard.status('sweeper');
        expect(st.blocked).toBe(true);
        expect(st.stats.distinctRatio).toBe(1);
        expect(st.stats.singletonShare).toBe(1);
        expect(st.reason).toMatch(/Harvest pattern/);
    });

    it('does not block below the volume floor, even for a pure sweep', () => {
        const shows = Array.from({ length: 999 }, (_, i) => 'tt' + String(2000000 + i));
        feed('small-sweep', shows);
        expect(guard.isBlocked('small-sweep')).toBe(false);
    });

    it('never blocks a repeat-heavy service integration', () => {
        // seanime-like: 1500 calls spread over 40 shows, queried constantly.
        const shows = Array.from({ length: 40 }, (_, i) => 'tt' + String(3000000 + i));
        for (let round = 0; round < 38; round++) feed('service', shows);
        expect(guard.status('service').stats.calls).toBe(1520);
        expect(guard.isBlocked('service')).toBe(false);
    });

    it('does not block a broad-but-real service (many shows, most re-queried)', () => {
        // 1200 calls over 600 shows, each queried exactly twice:
        // distinct ratio 0.5, singleton share 0 — well clear of the rule.
        const shows = Array.from({ length: 600 }, (_, i) => 'tt' + String(4000000 + i));
        feed('broad', shows);
        feed('broad', shows);
        const st = guard.status('broad');
        expect(st.stats.distinctRatio).toBe(0.5);
        expect(st.stats.singletonShare).toBe(0);
        expect(guard.isBlocked('broad')).toBe(false);
    });

    it('reset clears the block and the counters', async () => {
        const shows = Array.from({ length: 1000 }, (_, i) => 'tt' + String(5000000 + i));
        feed('sweeper2', shows);
        expect(guard.isBlocked('sweeper2')).toBe(true);
        await guard.reset('sweeper2');
        expect(guard.isBlocked('sweeper2')).toBe(false);
        expect(guard.status('sweeper2').stats.calls).toBe(0);
    });
});

describe('harvest-guard extractShowId forms (audit fixes)', () => {
    const { extractShowId } = require('../../src/services/harvest-guard');
    it('reads the SponsorBlock-style ?videoID= query parameter', () => {
        expect(extractShowId('/api/v1/skipSegments?videoID=tt0903747:1:1')).toBe('tt0903747');
    });
    it('normalizes uppercase IMDb IDs', () => {
        expect(extractShowId('/api/v1/segments/TT0903747:1:1')).toBe('tt0903747');
        expect(extractShowId('/api/v1/skipSegments?videoID=TT0903747')).toBe('tt0903747');
    });
    it('still reads the plain path form', () => {
        expect(extractShowId('/api/v1/segments/tt0903747:1:1')).toBe('tt0903747');
    });
});
