const request = require('supertest');

// Server-level security tests (arch plan item 5): the CORS split for
// /api/admin, stock Swagger UI at /api-docs, the /api.html landing
// page, and the playback rate limiter's pass-through behavior. These import
// the real app from server.js (importing does not start the listener
// or the indexer; routes that need MongoDB are not exercised beyond
// their guard/limiter behavior).

process.env.ADMIN_PASSWORD = 's3cret-admin';
process.env.TOKEN_SECRET = 'server-security-test-secret';
process.env.PUBLIC_URL = 'https://introhater.example';

const app = require('../../server');

describe('server security surface (item 5)', () => {
    it('GET /api.html serves the API landing page', async () => {
        const res = await request(app).get('/api.html');
        expect(res.statusCode).toBe(200);
        expect(res.text).toContain('The IntroHater API');
        expect(res.text).toContain('/api-docs');
    });

    it('GET /api-docs serves stock Swagger UI', async () => {
        const res = await request(app).get('/api-docs/');
        expect(res.statusCode).toBe(200);
        expect(res.text.toLowerCase()).toContain('swagger');
    });

    it('GET /api/swagger.json still serves the spec, with the session-based Admin docs', async () => {
        const res = await request(app).get('/api/swagger.json');
        expect(res.statusCode).toBe(200);
        expect(res.body.info).toBeTruthy();
        expect(res.body.paths['/api/admin/login']).toBeTruthy();
        const adminTag = (res.body.tags || []).find((t) => t.name === 'Admin');
        expect(adminTag.description).toMatch(/session cookie/i);
        expect(res.body.components.securitySchemes.AdminSession).toMatchObject({
            in: 'cookie',
            name: 'ih_admin_session'
        });
        // No admin operation may document a password request body anymore
        // (login is the single exception).
        for (const [pathName, ops] of Object.entries(res.body.paths)) {
            if (!pathName.startsWith('/api/admin') || pathName === '/api/admin/login') continue;
            for (const op of Object.values(ops)) {
                const schema = op.requestBody?.content?.['application/json']?.schema;
                expect(schema?.properties?.password).toBeUndefined();
                expect(schema?.required || []).not.toContain('password');
            }
        }
    });

    it('CORS: foreign origin gets NO allow-origin on admin routes', async () => {
        const res = await request(app)
            .get('/api/admin/session')
            .set('Origin', 'https://evil.example');
        expect(res.statusCode).toBe(200);
        // The browser-enforced invariant: without an
        // Access-Control-Allow-Origin naming the foreign origin (or
        // '*'), a credentialed cross-origin read is blocked, full
        // stop. (The cors package still emits
        // Access-Control-Allow-Credentials on its own; that header
        // grants nothing without a matching allow-origin.)
        expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('CORS: the site origin is reflected with credentials on admin routes', async () => {
        const res = await request(app)
            .get('/api/admin/session')
            .set('Origin', 'https://introhater.example');
        expect(res.headers['access-control-allow-origin']).toBe('https://introhater.example');
        expect(res.headers['access-control-allow-credentials']).toBe('true');
    });

    it('CORS: public routes keep the wildcard policy', async () => {
        const res = await request(app)
            .get('/ping')
            .set('Origin', 'https://evil.example');
        expect(res.headers['access-control-allow-origin']).toBe('*');
    });

    it('admin login works end-to-end through the full app (minus the DB-backed routes)', async () => {
        const wrong = await request(app).post('/api/admin/login').send({ password: 'nope' });
        expect(wrong.statusCode).toBe(401);

        const ok = await request(app).post('/api/admin/login').send({ password: 's3cret-admin' });
        expect(ok.statusCode).toBe(200);
        const cookie = (ok.headers['set-cookie'] || []).find((c) => c.startsWith('ih_admin_session='));
        expect(cookie).toBeTruthy();
        expect(cookie).toMatch(/HttpOnly/i);
    });

    it('playback limiter lets a normal manifest fetch through (and reports its headers)', async () => {
        // The per-config addon manifest is the router-served shape;
        // the bare /manifest.json is the static PWA manifest.
        const res = await request(app).get('/somecfg/manifest.json');
        expect(res.statusCode).not.toBe(429);
        const headerNames = Object.keys(res.headers);
        expect(headerNames.some((h) => h.includes('ratelimit'))).toBe(true);
    });

    it('validate-config is rate limited at the SUBMIT size (10/15min/IP)', async () => {
        // Empty body short-circuits both upstream checks, so these
        // calls are fast; the first 10 pass the limiter, the 11th 429s.
        for (let i = 0; i < 10; i++) {
            const res = await request(app).post('/api/validate-config').send({});
            expect(res.statusCode).not.toBe(429);
        }
        const eleventh = await request(app).post('/api/validate-config').send({});
        expect(eleventh.statusCode).toBe(429);
    });

    it('playback limiter also covers the configured stream path shape', async () => {
        const res = await request(app).get('/somecfg/stream/movie/tt1234567.json');
        expect(res.statusCode).not.toBe(429);
        const headerNames = Object.keys(res.headers);
        expect(headerNames.some((h) => h.includes('ratelimit'))).toBe(true);
    });
});
