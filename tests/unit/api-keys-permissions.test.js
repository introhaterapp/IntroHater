const express = require('express');
const request = require('supertest');

// P-2: API key creation must validate permissions against the allowlist
// (read:segments | read:stats | write:segments). Arbitrary strings
// used to be stored verbatim on the key. arm107 made write:segments
// self-serve: a console key may carry it, and its submissions land
// unverified in the moderation queue under the owner's account with
// a per-key submit cap (see api-keys-write.test.js for the
// enable-on-existing-key route).

jest.mock('../../src/services/apiKey', () => ({
    generateApiKey: jest.fn(async (userId, name, permissions) => ({
        _id: 'key1',
        name,
        key: 'ih_test_key',
        permissions,
        createdAt: new Date().toISOString()
    })),
    getUserKeys: jest.fn().mockResolvedValue([]),
    getUserUsageStats: jest.fn().mockResolvedValue([]),
    revokeKey: jest.fn().mockResolvedValue(true),
    getKeysWithUserInfo: jest.fn().mockResolvedValue([]),
    getUsageForAllKeys: jest.fn().mockResolvedValue({})
}));

function buildApp() {
    jest.resetModules();
    const router = require('../../src/routes/apiKeys');
    const app = express();
    app.use(express.json());
    // Simulate the OIDC session the route relies on.
    app.use((req, res, next) => {
        req.oidc = { isAuthenticated: () => true, user: { sub: 'user-1', email: 'a@b.c' } };
        next();
    });
    app.use('/api/keys', router);
    return app;
}

describe('POST /api/keys permission validation (P-2)', () => {
    it('defaults to read:segments when permissions omitted', async () => {
        const res = await request(buildApp()).post('/api/keys').send({ name: 'k1' });
        expect(res.statusCode).toBe(201);
        expect(res.body.apiKey.permissions).toEqual(['read:segments']);
    });

    it('accepts allowlisted permissions and dedupes them', async () => {
        const res = await request(buildApp()).post('/api/keys')
            .send({ name: 'k2', permissions: ['read:segments', 'read:stats', 'read:segments'] });
        expect(res.statusCode).toBe(201);
        expect(res.body.apiKey.permissions).toEqual(['read:segments', 'read:stats']);
    });

    it('accepts write:segments (self-serve since arm107)', async () => {
        const res = await request(buildApp()).post('/api/keys')
            .send({ name: 'k2w', permissions: ['read:segments', 'write:segments'] });
        expect(res.statusCode).toBe(201);
        expect(res.body.apiKey.permissions).toEqual(['read:segments', 'write:segments']);
    });

    it('rejects unknown permissions with 400', async () => {
        const res = await request(buildApp()).post('/api/keys')
            .send({ name: 'k3', permissions: ['read:segments', 'admin:all'] });
        expect(res.statusCode).toBe(400);
        expect(res.body.error).toMatch(/Unknown permissions/);
    });

    it('rejects a non-array permissions value with 400', async () => {
        const res = await request(buildApp()).post('/api/keys')
            .send({ name: 'k4', permissions: 'read:segments' });
        expect(res.statusCode).toBe(400);
    });

    it('rejects an empty permissions array with 400', async () => {
        const res = await request(buildApp()).post('/api/keys')
            .send({ name: 'k5', permissions: [] });
        expect(res.statusCode).toBe(400);
    });
});
