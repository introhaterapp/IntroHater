const express = require('express');
const request = require('supertest');

// Regression tests for the moderation (admin panel) auth check.
// The old inline check was `if (password !== ADMIN_PASS)`: when the
// ADMIN_PASSWORD env var was not set, ADMIN_PASS was undefined and a
// request body with NO password field also produced undefined — the two
// compared equal and the request was authorized. Admin auth must fail
// closed when the password is unconfigured.

jest.mock('../../src/services/skip-service', () => ({
    getPendingModeration: jest.fn().mockResolvedValue({ pending: [], reported: [] })
}));
jest.mock('../../src/services/cache-service', () => ({
    getMetadata: jest.fn(() => null),
    setMetadata: jest.fn()
}));
jest.mock('../../src/services/indexer', () => ({
    getIntroDBState: jest.fn().mockResolvedValue({ ok: true }),
    triggerIntroDBIndex: jest.fn(),
    resetIntroDBState: jest.fn()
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

describe('admin password check (moderation routes)', () => {
    const ORIGINAL = process.env.ADMIN_PASSWORD;

    afterEach(() => {
        if (ORIGINAL === undefined) delete process.env.ADMIN_PASSWORD;
        else process.env.ADMIN_PASSWORD = ORIGINAL;
    });

    it('fails closed when ADMIN_PASSWORD is not configured — empty body', async () => {
        delete process.env.ADMIN_PASSWORD;
        const app = buildApp();
        const res = await request(app).post('/api/admin/pending').send({});
        expect(res.statusCode).toBe(401);
    });

    it('fails closed when ADMIN_PASSWORD is not configured — any password', async () => {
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

    it('rejects a wrong password when configured', async () => {
        process.env.ADMIN_PASSWORD = 's3cret-admin';
        const app = buildApp();
        const res = await request(app).post('/api/admin/pending').send({ password: 'wrong' });
        expect(res.statusCode).toBe(401);
    });

    it('rejects an empty-string password when configured', async () => {
        process.env.ADMIN_PASSWORD = 's3cret-admin';
        const app = buildApp();
        const res = await request(app).post('/api/admin/pending').send({ password: '' });
        expect(res.statusCode).toBe(401);
    });

    it('accepts the correct password when configured', async () => {
        process.env.ADMIN_PASSWORD = 's3cret-admin';
        const app = buildApp();
        const res = await request(app).post('/api/admin/pending').send({ password: 's3cret-admin' });
        expect(res.statusCode).toBe(200);
    });
});
