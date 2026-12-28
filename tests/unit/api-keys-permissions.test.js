const express = require('express');
const request = require('supertest');

// P-2: API key creation must validate permissions against the allowlist
// (read:segments | read:stats). Arbitrary strings used to be stored
// verbatim on the key. Write permissions are deliberately NOT mintable
// here: write keys are created by admins only, so a stored write key
// can never be self-served from the dashboard.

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

    it('rejects write:segments with 400 (write keys are admin-minted only)', async () => {
        const res = await request(buildApp()).post('/api/keys')
            .send({ name: 'k2w', permissions: ['write:segments'] });
        expect(res.statusCode).toBe(400);
        expect(res.body.error).toMatch(/Unknown permissions/);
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
