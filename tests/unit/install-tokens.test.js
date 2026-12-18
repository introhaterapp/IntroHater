// Opaque install tokens: the stored form must never be usable on its own
// (hash + AES-256-GCM ciphertext only), resolution round-trips through the
// encryption, tampering and revocation both fail closed, and the whole
// service refuses to run without CONFIG_ENCRYPTION_KEY.

function makeCollection() {
    const docs = [];
    const matches = (doc, query) => Object.entries(query).every(([k, v]) => String(doc[k]) === String(v));
    return {
        docs,
        createIndex: jest.fn(async () => {}),
        find: (query = {}) => ({ toArray: async () => docs.filter((d) => matches(d, query)) }),
        findOne: async (query = {}) => docs.find((d) => matches(d, query)) || null,
        insertOne: async (doc) => { docs.push(doc); return { insertedId: 'id-' + docs.length }; },
        updateOne: async (filter, update) => {
            const doc = docs.find((d) => matches(d, filter));
            if (!doc) return { modifiedCount: 0 };
            if (update.$set) Object.assign(doc, update.$set);
            return { modifiedCount: 1 };
        }
    };
}

const mockCollections = { installTokens: makeCollection() };
jest.mock('../../src/services/mongodb', () => ({
    getCollection: jest.fn(async (name) => mockCollections[name])
}));

const service = require('../../src/services/install-tokens');
const crypto = require('crypto');

const KEY_HEX = crypto.randomBytes(32).toString('hex');
const CONFIG = 'realdebrid:RDKEY123+torbox:TBKEY456';

describe('install token crypto helpers', () => {
    it('loads a 32-byte key from hex or base64, rejects anything else', () => {
        expect(service.loadEncryptionKey({ CONFIG_ENCRYPTION_KEY: KEY_HEX }).length).toBe(32);
        const b64 = Buffer.from(KEY_HEX, 'hex').toString('base64');
        expect(service.loadEncryptionKey({ CONFIG_ENCRYPTION_KEY: b64 }).length).toBe(32);
        expect(service.loadEncryptionKey({})).toBeNull();
        expect(service.loadEncryptionKey({ CONFIG_ENCRYPTION_KEY: 'short' })).toBeNull();
        expect(service.loadEncryptionKey({ CONFIG_ENCRYPTION_KEY: 'z'.repeat(64) })).toBeNull();
    });

    it('encrypt/decrypt round-trips and detects tampering', () => {
        const key = Buffer.from(KEY_HEX, 'hex');
        const payload = service.encryptPayload(key, CONFIG);
        expect(service.decryptPayload(key, payload)).toBe(CONFIG);
        const tampered = { ...payload, data: Buffer.from('forged-config').toString('base64') };
        expect(() => service.decryptPayload(key, tampered)).toThrow();
        const otherKey = crypto.randomBytes(32);
        expect(() => service.decryptPayload(otherKey, payload)).toThrow();
    });

    it('hashes tokens with SHA-256, never storing the token itself', () => {
        const token = 'abc123';
        expect(service.hashToken(token)).toBe(crypto.createHash('sha256').update(token).digest('hex'));
    });
});

describe('install token service', () => {
    beforeEach(() => {
        mockCollections.installTokens.docs.length = 0;
        service.cache.clear();
        service.tokens = null;
        process.env.CONFIG_ENCRYPTION_KEY = KEY_HEX;
    });

    afterAll(() => {
        delete process.env.CONFIG_ENCRYPTION_KEY;
    });

    it('mints a token and stores only its hash and ciphertext', async () => {
        const { token, providers } = await service.createToken(CONFIG, { ownerSub: 'auth0|user1' });
        expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(providers).toEqual(expect.arrayContaining(['realdebrid', 'torbox']));
        const stored = mockCollections.installTokens.docs[0];
        expect(stored.tokenHash).toBe(service.hashToken(token));
        expect(JSON.stringify(stored)).not.toContain('RDKEY123');
        expect(JSON.stringify(stored)).not.toContain(token);
        expect(stored.ownerSub).toBe('auth0|user1');
        expect(stored.revokedAt).toBeNull();
    });

    it('resolves a token back to the exact config string', async () => {
        const { token } = await service.createToken(CONFIG);
        expect(await service.resolveToken(token)).toBe(CONFIG);
        // Second resolve is served from cache and still exact.
        expect(await service.resolveToken(token)).toBe(CONFIG);
    });

    it('returns null for unknown, malformed, and revoked tokens', async () => {
        const { token } = await service.createToken(CONFIG);
        expect(await service.resolveToken('not-a-real-token')).toBeNull();
        expect(await service.resolveToken('')).toBeNull();
        expect(await service.resolveToken(null)).toBeNull();
        expect(await service.revokeToken(token)).toBe(true);
        expect(await service.resolveToken(token)).toBeNull();
        expect(await service.revokeToken(token)).toBe(false);
    });

    it('rejects an empty config (the only provider-less case)', async () => {
        // parseConfig's legacy fallback treats ANY non-empty string as a
        // Real-Debrid key, so a token wrapping an odd string behaves
        // exactly like the legacy URL did. Only an empty config parses to
        // zero providers and must be refused.
        await expect(service.createToken('')).rejects.toThrow(/no valid debrid provider/i);
        await expect(service.createToken(null)).rejects.toThrow(/no valid debrid provider/i);
        expect(mockCollections.installTokens.docs.length).toBe(0);
    });

    it('fails closed when CONFIG_ENCRYPTION_KEY is missing', async () => {
        delete process.env.CONFIG_ENCRYPTION_KEY;
        await expect(service.createToken(CONFIG)).rejects.toThrow(/CONFIG_ENCRYPTION_KEY/);
        const { token } = await (async () => {
            process.env.CONFIG_ENCRYPTION_KEY = KEY_HEX;
            return service.createToken(CONFIG);
        })();
        delete process.env.CONFIG_ENCRYPTION_KEY;
        service.cache.clear();
        await expect(service.resolveToken(token)).rejects.toThrow(/CONFIG_ENCRYPTION_KEY/);
    });

    it('lists tokens for an owner as metadata only and revokes by id', async () => {
        const { token } = await service.createToken(CONFIG, { ownerSub: 'auth0|user1' });
        await service.createToken('premiumize:PMKEY', { ownerSub: 'auth0|user2' });
        const list = await service.listTokensForOwner('auth0|user1');
        expect(list.length).toBe(1);
        expect(list[0].providers).toEqual(expect.arrayContaining(['realdebrid', 'torbox']));
        expect(JSON.stringify(list)).not.toContain('RDKEY123');
        expect(await service.revokeTokenById('auth0|user2', list[0].id)).toBe(false);
        expect(await service.revokeTokenById('auth0|user1', list[0].id)).toBe(true);
        expect(await service.resolveToken(token)).toBeNull();
    });
});
