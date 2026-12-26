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
    guard._ipState.clear();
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

describe('IP buckets (media-server retune, Dec 2026)', () => {
    const ep = (show, s, e) => `/api/v1/segments/${show}:${s}:${e}`;

    it('does not block a media-server library scan (many episodes per show)', () => {
        // 10 shows x 30 episodes each, every episode queried once: the
        // Jellyfin/Emby library-scan shape that the old rule banned.
        for (let show = 0; show < 10; show++) {
            for (let e = 1; e <= 30; e++) {
                guard.observeIp('203.0.113.10', ep('tt' + (2000000 + show), 1, e));
            }
        }
        expect(guard.isBlockedIp('203.0.113.10')).toBe(false);
    });

    it('blocks a show walk (hundreds of shows, one episode each)', () => {
        for (let show = 0; show < 300; show++) {
            guard.observeIp('203.0.113.11', ep('tt' + (3000000 + show), 1, 1));
        }
        expect(guard.isBlockedIp('203.0.113.11')).toBe(true);
    });

    it('does not block below the call floor even for a pure show walk', () => {
        for (let show = 0; show < 100; show++) {
            guard.observeIp('203.0.113.12', ep('tt' + (4000000 + show), 1, 1));
        }
        expect(guard.isBlockedIp('203.0.113.12')).toBe(false);
    });

    it('does not block a big single-show archive binge', () => {
        for (let e = 1; e <= 400; e++) {
            guard.observeIp('203.0.113.13', ep('tt5000000', 1, e));
        }
        expect(guard.isBlockedIp('203.0.113.13')).toBe(false);
    });
});
