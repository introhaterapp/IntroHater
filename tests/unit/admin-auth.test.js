const express = require('express');
const request = require('supertest');

// Admin auth tests (arch plan item 5: session-based admin auth).
//
// History: the original suite pinned the fail-closed password check
// (the pre-B-fix inline `password !== ADMIN_PASS` comparison passed
// when both sides were undefined). Item 5 replaced body-password auth
// with POST /api/admin/login -> signed httpOnly session cookie. The
// fail-closed cases are kept (restated for the session model: no
// cookie, no access — whatever the body says), and the old
// "correct body password succeeds" case is now asserted REJECTED.

jest.mock('../../src/services/skip-service', () => ({
    getPendingModeration: jest.fn().mockResolvedValue({ pending: [], reported: [] })
}));
jest.mock('../../src/services/cache-service', () => ({
    getMetadata: jest.fn(() => null),
    setMetadata: jest.fn()
}));
jest.mock('../../src/services/indexer', () => ({
    getIntroLookupState: jest.fn().mockResolvedValue({ ok: true }),
    triggerIntroLookupIndex: jest.fn(),
    resetIntroLookupState: jest.fn()
}));
jest.mock('../../src/repositories/banner.repository', () => ({
    getBannerConfig: jest.fn().mockResolvedValue({}),
    updateBannerConfig: jest.fn()
}));
jest.mock('axios');

const fs = require('fs');
const path = require('path');
// The indexer admin routes live in a private module
// (src/routes/private/moderation-indexer.impl.js), which is not part
// of the public repository. The test for them runs only where the
// module is present; in public CI it is skipped and the skip shows
// in the suite output.
const INDEXER_ROUTES_PRESENT = fs.existsSync(path.join(__dirname, '../../src/routes/private/moderation-indexer.impl.js'));
const itImpl = INDEXER_ROUTES_PRESENT ? it : it.skip;

function buildApp() {
    jest.resetModules();
    const moderationRouter = require('../../src/routes/moderation');
    const app = express();
    app.use(express.json());
    app.use('/api', moderationRouter);
    return app;
}

function sessionCookieFrom(res) {
    const cookies = res.headers['set-cookie'] || [];
    const found = cookies.find((c) => c.startsWith('ih_admin_session='));
    return found ? found.split(';')[0] : null;
}

describe('admin session auth (moderation routes)', () => {
    const ORIGINAL = process.env.ADMIN_PASSWORD;

    afterEach(() => {
        if (ORIGINAL === undefined) delete process.env.ADMIN_PASSWORD;
        else process.env.ADMIN_PASSWORD = ORIGINAL;
    });

    it('fails closed when ADMIN_PASSWORD is not configured — no cookie', async () => {
        delete process.env.ADMIN_PASSWORD;
        const app = buildApp();
        const res = await request(app).post('/api/admin/pending').send({});
        expect(res.statusCode).toBe(401);
    });

    it('fails closed when ADMIN_PASSWORD is not configured — any body password', async () => {
        delete process.env.ADMIN_PASSWORD;
        const app = buildApp();
        const res = await request(app).post('/api/admin/pending').send({ password: 'guess' });
        expect(res.statusCode).toBe(401);
    });

    it('fails closed on the indexer endpoints too when unconfigured', async () => {
        delete process.env.ADMIN_PASSWORD;
        const app = buildApp();
        const res = await request(app).post('/api/admin/indexer/status').send({});
        expect(res.statusCode).toBe(401);
    });

    it('login fails closed when ADMIN_PASSWORD is not configured', async () => {
        delete process.env.ADMIN_PASSWORD;
        const app = buildApp();
        const res = await request(app).post('/api/admin/login').send({ password: 'anything' });
        expect(res.statusCode).toBe(401);
        expect(sessionCookieFrom(res)).toBeNull();
    });

    it('rejects the old body-password call even with the CORRECT password', async () => {
        process.env.ADMIN_PASSWORD = 's3cret-admin';
        const app = buildApp();
        const res = await request(app).post('/api/admin/pending').send({ password: 's3cret-admin' });
        expect(res.statusCode).toBe(401);
    });

    it('login rejects a wrong password and sets no cookie', async () => {
        process.env.ADMIN_PASSWORD = 's3cret-admin';
        const app = buildApp();
        const res = await request(app).post('/api/admin/login').send({ password: 'wrong' });
        expect(res.statusCode).toBe(401);
        expect(sessionCookieFrom(res)).toBeNull();
    });

    it('login with the correct password sets a signed httpOnly session cookie', async () => {
        process.env.ADMIN_PASSWORD = 's3cret-admin';
        const app = buildApp();
        const res = await request(app).post('/api/admin/login').send({ password: 's3cret-admin' });
        expect(res.statusCode).toBe(200);
        const raw = (res.headers['set-cookie'] || []).find((c) => c.startsWith('ih_admin_session='));
        expect(raw).toBeTruthy();
        expect(raw).toMatch(/HttpOnly/i);
        expect(raw).toMatch(/SameSite=Lax/i);
        // Token shape: base64url payload + '.' + base64url signature
        const value = raw.split(';')[0].slice('ih_admin_session='.length);
        expect(value.split('.')).toHaveLength(2);
    });

    it('session cookie unlocks the admin routes', async () => {
        process.env.ADMIN_PASSWORD = 's3cret-admin';
        const app = buildApp();
        const login = await request(app).post('/api/admin/login').send({ password: 's3cret-admin' });
        const cookie = sessionCookieFrom(login);
        expect(cookie).toBeTruthy();

        const pending = await request(app).post('/api/admin/pending').set('Cookie', cookie).send({});
        expect(pending.statusCode).toBe(200);
        expect(pending.body).toEqual({ pending: [], reported: [], absences: [] });
    });

    itImpl('session cookie unlocks the private indexer admin routes', async () => {
        process.env.ADMIN_PASSWORD = 's3cret-admin';
        const app = buildApp();
        const login = await request(app).post('/api/admin/login').send({ password: 's3cret-admin' });
        const cookie = sessionCookieFrom(login);
        expect(cookie).toBeTruthy();

        const indexer = await request(app).post('/api/admin/indexer/status').set('Cookie', cookie).send({});
        expect(indexer.statusCode).toBe(200);
    });

    it('a tampered session cookie is rejected', async () => {
        process.env.ADMIN_PASSWORD = 's3cret-admin';
        const app = buildApp();
        const login = await request(app).post('/api/admin/login').send({ password: 's3cret-admin' });
        const cookie = sessionCookieFrom(login);
        const tampered = cookie.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
        const res = await request(app).post('/api/admin/pending').set('Cookie', tampered).send({});
        expect(res.statusCode).toBe(401);
    });

    it('an expired session cookie is rejected', async () => {
        process.env.ADMIN_PASSWORD = 's3cret-admin';
        const app = buildApp();
        const { createAdminSessionToken, COOKIE_NAME } = require('../../src/middleware/adminAuth');
        const expired = createAdminSessionToken(Date.now() - 9 * 60 * 60 * 1000);
        const res = await request(app)
            .post('/api/admin/pending')
            .set('Cookie', `${COOKIE_NAME}=${expired}`)
            .send({});
        expect(res.statusCode).toBe(401);
    });

    it('/api/admin/session reports authentication state', async () => {
        process.env.ADMIN_PASSWORD = 's3cret-admin';
        const app = buildApp();

        const anon = await request(app).get('/api/admin/session');
        expect(anon.statusCode).toBe(200);
        expect(anon.body).toEqual({ authenticated: false });

        const login = await request(app).post('/api/admin/login').send({ password: 's3cret-admin' });
        const cookie = sessionCookieFrom(login);
        const authed = await request(app).get('/api/admin/session').set('Cookie', cookie);
        expect(authed.body).toEqual({ authenticated: true });
    });

    it('logout clears the session cookie', async () => {
        process.env.ADMIN_PASSWORD = 's3cret-admin';
        const app = buildApp();
        const login = await request(app).post('/api/admin/login').send({ password: 's3cret-admin' });
        const cookie = sessionCookieFrom(login);
        const res = await request(app).post('/api/admin/logout').set('Cookie', cookie);
        expect(res.statusCode).toBe(200);
        const cleared = (res.headers['set-cookie'] || []).find((c) => c.startsWith('ih_admin_session='));
        expect(cleared).toBeTruthy();
        expect(cleared).toMatch(/Max-Age=0/i);
    });

    it('login is rate limited — 5 attempts per window, then 429', async () => {
        process.env.ADMIN_PASSWORD = 's3cret-admin';
        const app = buildApp();
        for (let i = 0; i < 5; i++) {
            const res = await request(app).post('/api/admin/login').send({ password: 'wrong' });
            expect(res.statusCode).toBe(401);
        }
        const sixth = await request(app).post('/api/admin/login').send({ password: 'wrong' });
        expect(sixth.statusCode).toBe(429);
    });
});
