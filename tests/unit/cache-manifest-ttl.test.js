const cacheService = require('../../src/services/cache-service');

// HLS fix (review §3.4): generated manifests embed debrid direct URLs that
// expire within hours, so the manifest cache must have a TTL. It was
// constructed with ttl=null (never expires).
describe('manifest cache TTL', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        cacheService._manifestCache.clear();
    });

    it('serves a fresh manifest and expires it after the TTL', () => {
        const now = Date.now();
        const spy = jest.spyOn(Date, 'now').mockReturnValue(now);

        cacheService.setManifest('k1', '#EXTM3U');
        expect(cacheService.getManifest('k1')).toBe('#EXTM3U');
        expect(cacheService.hasManifest('k1')).toBe(true);

        // 61 minutes later: past the 1-hour TTL.
        spy.mockReturnValue(now + 61 * 60 * 1000);
        expect(cacheService.getManifest('k1')).toBeNull();
        expect(cacheService.hasManifest('k1')).toBe(false);
    });

    it('manifest cache is configured with a finite TTL', () => {
        expect(cacheService._manifestCache.ttlMs).toBeGreaterThan(0);
        expect(cacheService._manifestCache.ttlMs).toBeLessThanOrEqual(60 * 60 * 1000);
    });
});
