// Install token endpoints and the addon's /t/<token>/ routes: creation
// returns the token path, a missing encryption key surfaces as 503 (so
// the configure page can fall back), revocation works by possession of
// the token, and an unknown or revoked token never resolves a manifest
// or a stream list.

const express = require('express');
const request = require('supertest');

jest.mock('../../src/services/install-tokens', () => ({
    createToken: jest.fn(),
    resolveToken: jest.fn(),
    revokeToken: jest.fn(),
    listTokensForOwner: jest.fn(),
    revokeTokenById: jest.fn()
}));
jest.mock('../../src/services/skip-service', () => ({
    getSkipSegment: jest.fn(async () => null)
}));

const installTokens = require('../../src/services/install-tokens');
const tokenRouter = require('../../src/routes/installTokens');
const addonRouter = require('../../src/routes/addon');

const app = express();
app.use(express.json());
app.use('/api', tokenRouter);
app.use('/', addonRouter);

describe('POST /api/install-tokens', () => {
    beforeEach(() => jest.clearAllMocks());

    it('creates a token and returns its manifest path', async () => {
        installTokens.createToken.mockResolvedValue({ token: 'tok_abc', providers: ['realdebrid'], createdAt: new Date(0) });
        const res = await request(app).post('/api/install-tokens').send({ config: 'realdebrid:KEY' });
        expect(res.statusCode).toBe(201);
        expect(res.body.manifestPath).toBe('/t/tok_abc/manifest.json');
        expect(res.body.providers).toEqual(['realdebrid']);
    });

    it('maps a missing encryption key to 503 and an invalid config to 400', async () => {
        installTokens.createToken.mockRejectedValue(Object.assign(new Error('no key'), { code: 'CONFIG_ENCRYPTION_KEY_MISSING' }));
        const noKey = await request(app).post('/api/install-tokens').send({ config: 'realdebrid:KEY' });
        expect(noKey.statusCode).toBe(503);

        installTokens.createToken.mockRejectedValue(Object.assign(new Error('bad'), { code: 'INVALID_CONFIG' }));
        const bad = await request(app).post('/api/install-tokens').send({ config: 'x' });
        expect(bad.statusCode).toBe(400);

        const empty = await request(app).post('/api/install-tokens').send({});
        expect(empty.statusCode).toBe(400);
    });

    it('requires a session to list, and revokes by token possession', async () => {
        const list = await request(app).get('/api/install-tokens');
        expect(list.statusCode).toBe(401);

        installTokens.revokeToken.mockResolvedValue(true);
        const revoke = await request(app).post('/api/install-tokens/revoke').send({ token: 'tok_abc' });
        expect(revoke.statusCode).toBe(200);
        expect(revoke.body.revoked).toBe(true);
    });
});

describe('addon /t/:token routes', () => {
    beforeEach(() => jest.clearAllMocks());

    it('serves a configured manifest for a live token', async () => {
        installTokens.resolveToken.mockResolvedValue('realdebrid:KEY');
        const res = await request(app).get('/t/tok_abc/manifest.json');
        expect(res.statusCode).toBe(200);
        expect(res.body.description).toContain('(Configured)');
    });

    it('404s the manifest and empties streams for an unknown or revoked token', async () => {
        installTokens.resolveToken.mockResolvedValue(null);
        const manifest = await request(app).get('/t/nope/manifest.json');
        expect(manifest.statusCode).toBe(404);
        const streams = await request(app).get('/t/nope/stream/movie/tt0903747.json');
        expect(streams.statusCode).toBe(200);
        expect(streams.body.streams).toEqual([]);
    });
});
