const { classifyRequest, hstDateKey } = require('../../src/services/daily-stats');

describe('daily-stats classifyRequest', () => {
    it('counts API requests and segment serves', () => {
        expect(classifyRequest('GET', '/api/segments/tt0063929:1:1')).toEqual(['apiRequests', 'segmentServes']);
        expect(classifyRequest('GET', '/api/stats')).toEqual(['apiRequests']);
        expect(classifyRequest('POST', '/api/segments/tt0063929:1:1/vote')).toEqual(['apiRequests']);
    });

    it('never counts admin or docs traffic', () => {
        expect(classifyRequest('GET', '/api/admin/analytics')).toEqual([]);
        expect(classifyRequest('POST', '/api/admin/login')).toEqual([]);
        expect(classifyRequest('GET', '/api-docs')).toEqual([]);
    });

    it('counts addon manifest and stream requests, streams as serves', () => {
        expect(classifyRequest('GET', '/eyJmb28iOiJiYXIifQ/manifest.json')).toEqual(['addonRequests']);
        expect(classifyRequest('GET', '/eyJmb28iOiJiYXIifQ/stream/series/tt0063929:1:1.json'))
            .toEqual(['addonRequests', 'segmentServes']);
    });

    it('does not mistake the bare PWA manifest for the addon', () => {
        expect(classifyRequest('GET', '/manifest.json')).toEqual([]);
    });

    it('counts page views but not static assets', () => {
        expect(classifyRequest('GET', '/')).toContain('pageViews');
        expect(classifyRequest('GET', '/configure.html')).toContain('pageViews');
        expect(classifyRequest('GET', '/css/style.css')).toEqual([]);
        expect(classifyRequest('GET', '/assets/waddle-partA-hd.mp4')).toEqual([]);
        expect(classifyRequest('POST', '/configure.html')).toEqual([]);
    });
});

describe('daily-stats hstDateKey', () => {
    it('returns the Hawaii date, which lags UTC', () => {
        // 2026-12-17T05:30:00Z is 2026-12-16 19:30 in Honolulu (UTC-10).
        expect(hstDateKey(new Date('2026-12-17T05:30:00Z'))).toBe('2026-12-16');
        expect(hstDateKey(new Date('2026-12-17T12:00:00Z'))).toBe('2026-12-17');
    });
});
