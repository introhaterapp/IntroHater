// Self-serve write keys (arm107) — the console routes.
//
// POST /api/keys accepts write:segments at creation, and
// POST /api/keys/:id/permissions adds permissions to an existing
// key (the "enable segment submissions" action) without changing
// the key value. Ownership is enforced by the service match; a key
// that is not the caller's active key answers 404.

const express = require('express');
const request = require('supertest');

jest.mock('../../src/services/apiKey', () => ({
    generateApiKey: jest.fn(async (userId, name, permissions) => ({
        _id: 'key1',
        name,
        key: 'ih_test_key',
        permissions,
        createdAt: new Date().toISOString()
    })),
    getKeysByUser: jest.fn().mockResolvedValue([]),
    getUsageStats: jest.fn().mockResolvedValue([]),
    addPermissionsToKey: jest.fn(async (userId, keyId, permissions) => {
        if (keyId !== 'key1') return null;
        return {
            _id: 'key1', name: 'Existing', permissions: ['read:segments', ...permissions],
            createdAt: new Date().toISOString(), lastUsed: null, isActive: true, keyPrefix: 'abcd1234'
        };
    }),
    revokeKey: jest.fn().mockResolvedValue(true),
    getKeysWithUserInfo: jest.fn().mockResolvedValue([]),
    getUsageForAllKeys: jest.fn().mockResolvedValue({})
}));

function buildApp() {
    jest.resetModules();
    const router = require('../../src/routes/apiKeys');
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        req.oidc = { isAuthenticated: () => true, user: { sub: 'user-1', email: 'a@b.c' } };
        next();
    });
    app.use('/api/keys', router);
    return app;
}

describe('POST /api/keys/:id/permissions — enable submissions on an existing key', () => {
    it('adds write:segments and returns the updated key without its value', async () => {
        const res = await request(buildApp()).post('/api/keys/key1/permissions')
            .send({ permissions: ['write:segments'] });
        expect(res.statusCode).toBe(200);
        expect(res.body.apiKey.permissions).toEqual(['read:segments', 'write:segments']);
        expect(res.body.apiKey.key).toBeUndefined();
        expect(JSON.stringify(res.body)).not.toContain('ih_test_key');
    });

    it('answers 404 for a key the caller does not own', async () => {
        const res = await request(buildApp()).post('/api/keys/someone-elses/permissions')
            .send({ permissions: ['write:segments'] });
        expect(res.statusCode).toBe(404);
    });

    it('rejects unknown permissions with 400', async () => {
        const res = await request(buildApp()).post('/api/keys/key1/permissions')
            .send({ permissions: ['admin:all'] });
        expect(res.statusCode).toBe(400);
        expect(res.body.error).toMatch(/Unknown permissions/);
    });

    it('rejects a missing or empty permissions list with 400', async () => {
        const missing = await request(buildApp()).post('/api/keys/key1/permissions').send({});
        expect(missing.statusCode).toBe(400);
        const empty = await request(buildApp()).post('/api/keys/key1/permissions').send({ permissions: [] });
        expect(empty.statusCode).toBe(400);
        const notArray = await request(buildApp()).post('/api/keys/key1/permissions').send({ permissions: 'write:segments' });
        expect(notArray.statusCode).toBe(400);
    });

    it('dedupes repeated permissions before storing', async () => {
        const app = buildApp();
        // Required after buildApp: resetModules gives the router a
        // fresh mock instance, and this is that same instance.
        const apiKeyService = require('../../src/services/apiKey');
        await request(app).post('/api/keys/key1/permissions')
            .send({ permissions: ['write:segments', 'write:segments'] });
        expect(apiKeyService.addPermissionsToKey).toHaveBeenCalledWith('user-1', 'key1', ['write:segments']);
    });
});
