// Service-level tests for hashed API key storage: generation must never
// persist the plaintext, validation works from the hash, and legacy
// plaintext rows keep working while migrating on first use.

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
            if (update.$unset) Object.keys(update.$unset).forEach((k) => delete doc[k]);
            return { modifiedCount: 1 };
        },
        deleteOne: async () => ({ deletedCount: 0 }),
        deleteMany: async () => ({ deletedCount: 0 }),
        aggregate: () => ({ toArray: async () => [] })
    };
}

const mockCollections = { apiKeys: makeCollection(), apiUsage: makeCollection() };
jest.mock('../../src/services/mongodb', () => ({
    getCollection: jest.fn(async (name) => mockCollections[name])
}));

const apiKeyService = require('../../src/services/apiKey');
const { hashApiKey } = apiKeyService;

describe('API key hashing', () => {
    beforeEach(() => {
        mockCollections.apiKeys.docs.length = 0;
    });

    it('stores only the hash and prefix, never the plaintext', async () => {
        const created = await apiKeyService.generateApiKey('user-1', 'Test key');
        expect(created.key).toMatch(/^[0-9a-f]{64}$/);
        const stored = mockCollections.apiKeys.docs[0];
        expect(stored.key).toBeUndefined();
        expect(stored.keyHash).toBe(hashApiKey(created.key));
        expect(stored.keyPrefix).toBe(created.key.slice(0, 8));
        expect(JSON.stringify(stored)).not.toContain(created.key);
    });

    it('validates a presented key against the stored hash', async () => {
        const created = await apiKeyService.generateApiKey('user-2', 'K');
        const found = await apiKeyService.validateApiKey(created.key);
        expect(found).not.toBeNull();
        expect(found.userId).toBe('user-2');
        await expect(apiKeyService.validateApiKey('f'.repeat(64))).resolves.toBeNull();
    });

    it('migrates a legacy plaintext row on first validation', async () => {
        const legacyKey = 'a'.repeat(64);
        mockCollections.apiKeys.docs.push({
            userId: 'legacy-user', name: 'Old', key: legacyKey,
            permissions: [], isActive: true, createdAt: new Date()
        });
        const found = await apiKeyService.validateApiKey(legacyKey);
        expect(found).not.toBeNull();
        expect(found.userId).toBe('legacy-user');
        const stored = mockCollections.apiKeys.docs[0];
        expect(stored.key).toBeUndefined();
        expect(stored.keyHash).toBe(hashApiKey(legacyKey));
        // Second validation takes the hash path and still works.
        await expect(apiKeyService.validateApiKey(legacyKey)).resolves.not.toBeNull();
    });
});
