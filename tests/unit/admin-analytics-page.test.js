const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');

// Admin analytics page + endpoint tests.
//
// The analytics PAGE is docs/admin-analytics.html (a static admin
// page in the same family as admin.html / admin-keys.html); all of
// its data comes from GET /api/admin/analytics, which sits behind
// the admin session guard in src/routes/moderation.js. These tests
// pin the two halves of the owner's ask: the endpoint refuses
// unauthenticated requests and serves the analytics fields to an
// admin session, and the admin pages link to the analytics page and
// the page renders every analytics field block (daily keyed/keyless
// split, distinct visitors, the events block incl. the per-source
// split, and the API-key usage summary).

jest.mock('../../src/services/mongodb', () => ({
    getCollection: jest.fn(async () => null)
}));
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

describe('GET /api/admin/analytics auth + shape', () => {
    const ORIGINAL = process.env.ADMIN_PASSWORD;

    beforeEach(() => {
        process.env.ADMIN_PASSWORD = 'test-admin-password';
    });

    afterEach(() => {
        if (ORIGINAL === undefined) delete process.env.ADMIN_PASSWORD;
        else process.env.ADMIN_PASSWORD = ORIGINAL;
    });

    it('rejects unauthenticated requests', async () => {
        const app = buildApp();
        const res = await request(app).get('/api/admin/analytics');
        expect(res.statusCode).toBe(401);
    });

    it('rejects a request whose only credential is a body password', async () => {
        const app = buildApp();
        const res = await request(app).get('/api/admin/analytics').send({ password: 'test-admin-password' });
        expect(res.statusCode).toBe(401);
    });

    it('serves the analytics fields to an admin session', async () => {
        const app = buildApp();
        const login = await request(app).post('/api/admin/login').send({ password: 'test-admin-password' });
        expect(login.statusCode).toBe(200);
        const cookie = sessionCookieFrom(login);
        expect(cookie).toBeTruthy();

        const res = await request(app).get('/api/admin/analytics').set('Cookie', cookie);
        expect(res.statusCode).toBe(200);
        expect(res.body.generatedAt).toBeTruthy();
        expect(Array.isArray(res.body.daily)).toBe(true);
        expect(res.body).toHaveProperty('keylessVisitorsThisMonth');
        expect(res.body.events).toBeTruthy();
        expect(Array.isArray(res.body.events.days)).toBe(true);
        expect(Array.isArray(res.body.events.topMisses7d)).toBe(true);
        expect(res.body).toHaveProperty('apiUsage');
        expect(Array.isArray(res.body.keyDeepDive)).toBe(true);
        expect(Array.isArray(res.body.leaderboard)).toBe(true);
    });
});

describe('admin analytics page wiring', () => {
    const read = (rel) => fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');
    const adminSurface = () => [
        read('web/src/pages/admin.astro'),
        read('web/src/legacy/admin.html'),
        read('web/public/js/pages/admin.js')
    ].join('\n');
    const adminKeysSurface = () => [
        read('web/src/pages/admin-keys.astro'),
        read('web/src/legacy/admin-keys.html'),
        read('web/public/js/pages/admin-keys.js')
    ].join('\n');
    const analyticsSurface = () => [
        read('web/src/pages/admin-analytics.astro'),
        read('web/src/legacy/admin-analytics.html'),
        read('web/public/js/pages/admin-analytics.js')
    ].join('\n');

    it('admin.html nav links to the analytics page', () => {
        expect(adminSurface()).toContain('admin-analytics.html');
    });

    it('admin-keys.html nav links to the analytics page', () => {
        expect(adminKeysSurface()).toContain('admin-analytics.html');
    });

    it('the analytics page loads its data from the admin endpoint', () => {
        const page = analyticsSurface();
        expect(page).toContain('/api/admin/analytics');
        expect(page).toContain('/api/admin/login');
    });

    it('the analytics page renders the daily split, visitors, events and API usage fields', () => {
        const page = analyticsSurface();
        // Daily keyed/keyless split + distinct visitors.
        expect(page).toContain('apiRequestsKeyed');
        expect(page).toContain('apiRequestsKeyless');
        expect(page).toContain('addonRequestsKeyed');
        expect(page).toContain('addonRequestsKeyless');
        expect(page).toContain('uniqueVisitors');
        expect(page).toContain('keylessVisitorsThisMonth');
        // API-key usage summary.
        expect(page).toContain('apiUsage');
        expect(page).toContain('topKeys');
        // Events block: totals, per-client split, errors, top
        // misses, and the per-source split.
        expect(page).toContain('renderEvents');
        expect(page).toContain('byClient');
        expect(page).toContain('errorsByEndpoint');
        expect(page).toContain('topMisses7d');
        expect(page).toContain('bySource');
    });
});
