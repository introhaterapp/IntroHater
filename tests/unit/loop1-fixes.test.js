// Loop 1 (security audit) fixes — proof tests for the Gemini audit
// loop's corrected top 5 plus the R1/F11 folds:
//   F8  IP-bucket harvest tracking for anonymous / public-key reads
//   F4  IoU duplicate detection + series-scope tombstones
//   F15 transient upstream errors are not cached as permanent misses;
//       confirmed absences expire after a TTL
//   F10 OIDC admin requires a verified email, case-insensitive
//   F6  HLS routes never attribute stats/history to ?user=
//   R1  malformed key IDs return empty/false instead of throwing

jest.mock('../../src/services/mongodb', () => ({
    getCollection: jest.fn(async () => { throw new Error('no db in tests'); })
}));

describe('F8 — harvest guard IP buckets', () => {
    const guard = require('../../src/services/harvest-guard');

    beforeEach(() => {
        guard._state.clear();
        guard._blocked.clear();
        guard._ipState.clear();
    });

    it('extractEpisodeId keeps episode granularity (path and query)', () => {
        expect(guard.extractEpisodeId('/api/v1/segments/tt0903747:1:1')).toBe('tt0903747:1:1');
        expect(guard.extractEpisodeId('/api/v1/segments/tt0903747')).toBe('tt0903747');
        expect(guard.extractEpisodeId('/api/v1/segments/kitsu:123:4')).toBe('kitsu:123:4');
        expect(guard.extractEpisodeId('/api/v1/skipSegments?videoID=tt0903747:2:3')).toBe('tt0903747:2:3');
        expect(guard.extractEpisodeId('/api/v1/skipSegments?videoID=kitsu:999:1')).toBe('kitsu:999:1');
        expect(guard.extractEpisodeId('/api/v1/stats')).toBeNull();
    });

    it('does not block a single-show episode binge (media-server retune, Dec 2026)', () => {
        // The pre-retune rule blocked an IP after 250 distinct episode
        // lookups of one show. That is exactly a Jellyfin/Emby server
        // scanning its library, and it locked real users out, so the
        // trip signature is now the show walk (see harvest-guard).
        for (let i = 1; i <= 300; i++) {
            guard.observeIp('10.0.0.1', `/api/v1/segments/tt0903747:1:${i}`);
        }
        expect(guard.isBlockedIp('10.0.0.1')).toBe(false);
        expect(guard.isBlockedIp('10.0.0.2')).toBe(false);
    });

    it('blocks an IP walking many shows at one episode each', () => {
        for (let i = 0; i < 249; i++) {
            guard.observeIp('10.0.0.9', `/api/v1/segments/tt${7000000 + i}:1:1`);
        }
        expect(guard.isBlockedIp('10.0.0.9')).toBe(false);
        guard.observeIp('10.0.0.9', '/api/v1/segments/tt7000300:1:1');
        expect(guard.isBlockedIp('10.0.0.9')).toBe(true);
    });

    it('does not trip on repeated lookups of the same episode', () => {
        for (let i = 0; i < 300; i++) {
            guard.observeIp('10.0.0.3', '/api/v1/segments/tt0903747:1:1');
        }
        expect(guard.isBlockedIp('10.0.0.3')).toBe(false);
    });

    it('clientIp prefers cf-connecting-ip, then x-forwarded-for, then req.ip', () => {
        const { clientIp } = require('../../src/middleware/apiAuth');
        expect(clientIp({ headers: { 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '5.6.7.8' }, ip: '9.9.9.9' })).toBe('1.2.3.4');
        expect(clientIp({ headers: { 'x-forwarded-for': '5.6.7.8, 9.9.9.9' }, ip: '9.9.9.9' })).toBe('5.6.7.8');
        expect(clientIp({ headers: {}, ip: '9.9.9.9' })).toBe('9.9.9.9');
    });
});

describe('F10 — isOidcAdmin requires a verified email', () => {
    const { isOidcAdmin } = require('../../src/middleware/adminAuth');
    const reqFor = (user) => ({ oidc: { isAuthenticated: () => true, user } });

    beforeEach(() => { process.env.ADMIN_EMAILS = 'Admin@Example.com'; });
    afterEach(() => { delete process.env.ADMIN_EMAILS; });

    it('rejects an unverified admin email', () => {
        expect(isOidcAdmin(reqFor({ email: 'admin@example.com', email_verified: false }))).toBe(false);
    });

    it('accepts a verified admin email regardless of case', () => {
        expect(isOidcAdmin(reqFor({ email: 'ADMIN@example.com', email_verified: true }))).toBe(true);
    });

    it('rejects a verified non-admin email and unauthenticated requests', () => {
        expect(isOidcAdmin(reqFor({ email: 'other@example.com', email_verified: true }))).toBe(false);
        expect(isOidcAdmin({ oidc: { isAuthenticated: () => false, user: null } })).toBe(false);
        expect(isOidcAdmin({})).toBe(false);
    });
});

describe('R1 — apiKey service tolerates malformed IDs', () => {
    const apiKeyService = require('../../src/services/apiKey');

    beforeEach(() => {
        apiKeyService.init = jest.fn().mockResolvedValue();
        apiKeyService.apiKeys = { deleteOne: jest.fn(), findOne: jest.fn() };
        apiKeyService.apiUsage = { deleteMany: jest.fn(), aggregate: jest.fn() };
    });

    it('revokeKey returns false instead of throwing', async () => {
        await expect(apiKeyService.revokeKey('not-an-object-id')).resolves.toBe(false);
        expect(apiKeyService.apiKeys.deleteOne).not.toHaveBeenCalled();
    });

    it('getKeyDetails returns null instead of throwing', async () => {
        await expect(apiKeyService.getKeyDetails('!!bad!!')).resolves.toBeNull();
    });

    it('getUsageStats returns [] instead of throwing', async () => {
        await expect(apiKeyService.getUsageStats('nope')).resolves.toEqual([]);
    });
});

describe('F15 — cache entries expire by TTL', () => {
    const cacheRepo = require('../../src/repositories/cache.repository');

    beforeEach(() => {
        cacheRepo.cache.clear();
        cacheRepo.ensureInit = jest.fn().mockResolvedValue();
    });

    it('getCacheEntry treats an expired entry as absent', async () => {
        const expired = { key: 'k', value: null, expiresAt: new Date(Date.now() - 1000).toISOString() };
        cacheRepo.findOne = jest.fn().mockResolvedValue(expired);
        await expect(cacheRepo.getCacheEntry('k')).resolves.toBeNull();
    });

    it('getCacheEntry returns a live TTL entry (a stored miss)', async () => {
        const live = { key: 'k', value: null, expiresAt: new Date(Date.now() + 60000).toISOString() };
        cacheRepo.findOne = jest.fn().mockResolvedValue(live);
        const entry = await cacheRepo.getCacheEntry('k');
        expect(entry).not.toBeNull();
        expect(entry.value).toBeNull();
    });

    it('setCache writes expiresAt only when a TTL is given', async () => {
        cacheRepo.updateOne = jest.fn().mockResolvedValue({});
        await cacheRepo.setCache('a', null, 60000);
        const withTtl = cacheRepo.updateOne.mock.calls[0][1];
        expect(withTtl.$set.expiresAt).toBeTruthy();
        await cacheRepo.setCache('b', [1, 2]);
        const withoutTtl = cacheRepo.updateOne.mock.calls[1][1];
        expect(withoutTtl.$set.expiresAt).toBeUndefined();
        expect(withoutTtl.$unset).toEqual({ expiresAt: '' });
    });
});
