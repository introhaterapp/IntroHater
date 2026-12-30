const { createPageRedirects } = require('../../src/middleware/pageRedirects');

function run(mw, req) {
    const res = {
        status: null,
        location: null,
        redirect(code, url) { this.status = code; this.location = url; return this; }
    };
    let nextCalled = false;
    mw(req, res, () => { nextCalled = true; });
    return { res, nextCalled };
}

const slugs = new Set(['catalog', 'contribute', 'leaderboard', 'faq', 'play', 'profile', 'review', 'api-keys', 'index']);

describe('page redirects (arm108)', () => {
    const mw = createPageRedirects('/nonexistent-dist', slugs);

    it('redirects a bare page path to its .html form', () => {
        const { res, nextCalled } = run(mw, { method: 'GET', path: '/catalog', query: {}, originalUrl: '/catalog' });
        expect(nextCalled).toBe(false);
        expect(res.status).toBe(301);
        expect(res.location).toBe('/catalog.html');
    });

    it('preserves the query string', () => {
        const { res } = run(mw, { method: 'GET', path: '/catalog', query: { q: 'frieren' }, originalUrl: '/catalog?q=frieren' });
        expect(res.location).toBe('/catalog.html?q=frieren');
    });

    it('redirects /index to the homepage', () => {
        const { res } = run(mw, { method: 'GET', path: '/index', query: {}, originalUrl: '/index' });
        expect(res.location).toBe('/');
    });

    it('passes API paths through untouched', () => {
        for (const path of ['/api', '/api/stats', '/api/v1/segments/tt1:1:1']) {
            const { nextCalled, res } = run(mw, { method: 'GET', path, query: {}, originalUrl: path });
            expect(nextCalled).toBe(true);
            expect(res.status).toBeNull();
        }
    });

    it('passes unknown slugs through (genuine 404s stay 404s)', () => {
        const { nextCalled } = run(mw, { method: 'GET', path: '/definitely-not-a-page', query: {}, originalUrl: '/definitely-not-a-page' });
        expect(nextCalled).toBe(true);
    });

    it('passes multi-segment and dotted paths through', () => {
        for (const path of ['/t/abc123', '/manifest.json', '/some-config/configure', '/play.html']) {
            const { nextCalled } = run(mw, { method: 'GET', path, query: {}, originalUrl: path });
            expect(nextCalled).toBe(true);
        }
    });

    it('does not redirect non-GET/HEAD methods', () => {
        const { nextCalled } = run(mw, { method: 'POST', path: '/catalog', query: {}, originalUrl: '/catalog' });
        expect(nextCalled).toBe(true);
    });

    it('redirects bare /play but never the HLS resolver form (?url=)', () => {
        const bare = run(mw, { method: 'GET', path: '/play', query: {}, originalUrl: '/play' });
        expect(bare.res.location).toBe('/play.html');
        const resolver = run(mw, { method: 'GET', path: '/play', query: { url: 'https://example.com/v.mp4' }, originalUrl: '/play?url=https%3A%2F%2Fexample.com%2Fv.mp4' });
        expect(resolver.nextCalled).toBe(true);
        expect(resolver.res.status).toBeNull();
    });

    it('never redirects reserved slugs even if a page file existed', () => {
        const withReserved = createPageRedirects('/nonexistent-dist', new Set(['configure', 'install', 'login', 'logout', 'callback']));
        for (const path of ['/configure', '/install', '/login', '/logout', '/callback']) {
            const { nextCalled } = run(withReserved, { method: 'GET', path, query: {}, originalUrl: path });
            expect(nextCalled).toBe(true);
        }
    });
});
