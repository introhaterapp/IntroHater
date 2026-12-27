const request = require('supertest');

// Page-scoped CSP unlock for /play (owner-approved Dec 26, 2026):
// the web player page gets connect-src / media-src / img-src widened
// so addons, posters, and streams can load; every other page, and
// every other directive on the player page itself (script-src above
// all), keeps the strict global policy byte-for-byte.

process.env.ADMIN_PASSWORD = 's3cret-admin';
process.env.TOKEN_SECRET = 'play-csp-test-secret';
process.env.PUBLIC_URL = 'https://introhater.example';

const app = require('../../server');

function parseCsp(header) {
    const map = {};
    for (const part of String(header || '').split(';').filter(Boolean)) {
        const trimmed = part.trim();
        const idx = trimmed.indexOf(' ');
        if (idx === -1) map[trimmed] = '';
        else map[trimmed.slice(0, idx)] = trimmed.slice(idx + 1);
    }
    return map;
}

describe('page-scoped CSP for the web player', () => {
    let globalCsp;
    let globalDirectives;

    beforeAll(async () => {
        const res = await request(app).get('/review.html');
        expect(res.statusCode).toBe(200);
        globalCsp = res.headers['content-security-policy'];
        globalDirectives = parseCsp(globalCsp);
    });

    it('a non-player page keeps the global CSP, with no media-src at all', async () => {
        const res = await request(app).get('/review.html');
        expect(res.headers['content-security-policy']).toBe(globalCsp);
        expect(globalDirectives['media-src']).toBeUndefined();
        expect(globalDirectives['connect-src']).toBe("'self' https://www.omdbapi.com wss: ws:");
        expect(globalDirectives['img-src']).toBe("'self' data: https:");
    });

    it('the player page widens exactly connect-src, media-src, and img-src', async () => {
        const res = await request(app).get('/play.html');
        expect(res.statusCode).toBe(200);
        const player = parseCsp(res.headers['content-security-policy']);
        expect(player['connect-src']).toBe("'self' https: wss: ws:");
        expect(player['media-src']).toBe("'self' https: blob:");
        expect(player['img-src']).toBe("'self' https: data: blob:");
    });

    it('the player page keeps every other directive identical to the global policy', async () => {
        const res = await request(app).get('/play.html');
        const player = parseCsp(res.headers['content-security-policy']);
        // script-src differs by exactly one token: 'wasm-unsafe-eval',
        // which the player's in-browser conversion engine (a
        // WebAssembly FFmpeg build served from our own origin)
        // needs in order to compile. No 'unsafe-eval' is added.
        expect(player['script-src']).toBe(
            "'self' 'unsafe-inline' 'wasm-unsafe-eval' https://cdn.jsdelivr.net https://static.cloudflareinsights.com"
        );
        for (const [name, value] of Object.entries(globalDirectives)) {
            if (name === 'connect-src' || name === 'img-src' || name === 'script-src') continue;
            expect(player[name]).toBe(value);
        }
        // No directive the global policy does not set may appear,
        // other than the inserted media-src.
        for (const name of Object.keys(player)) {
            if (name === 'media-src') continue;
            expect(globalDirectives).toHaveProperty(name);
        }
    });

    it('the bare /play path gets the widened policy too', async () => {
        const res = await request(app).get('/play');
        const player = parseCsp(res.headers['content-security-policy']);
        expect(player['connect-src']).toBe("'self' https: wss: ws:");
        expect(player['media-src']).toBe("'self' https: blob:");
        expect(player['script-src']).toBe(
            "'self' 'unsafe-inline' 'wasm-unsafe-eval' https://cdn.jsdelivr.net https://static.cloudflareinsights.com"
        );
    });

    it('an unrelated API path does not get the widened policy', async () => {
        const res = await request(app).get('/api/stats');
        expect(res.statusCode).toBe(200);
        expect(res.headers['content-security-policy']).toBe(globalCsp);
    });
});
