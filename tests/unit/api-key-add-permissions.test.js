// Self-serve write keys (arm107) — apiKeyService.addPermissionsToKey.
//
// The service half of the console's "enable segment submissions"
// action: permissions are added to the caller's own active key with
// $addToSet (idempotent, no duplicates), the key value and hash are
// untouched, and a key owned by someone else, an inactive key, or a
// malformed ID matches nothing and returns null.

const { ObjectId } = require('mongodb');

function makeCollection() {
    const docs = [];
    const matches = (doc, query) => Object.entries(query).every(([k, v]) => String(doc[k]) === String(v));
    return {
        docs,
        createIndex: jest.fn(async () => {}),
        find: (query = {}) => ({ toArray: async () => docs.filter((d) => matches(d, query)) }),
        findOne: async (query = {}) => docs.find((d) => matches(d, query)) || null,
        insertOne: async (doc) => { docs.push(doc); return { insertedId: doc._id }; },
        updateOne: async (filter, update) => {
            const doc = docs.find((d) => matches(d, filter));
            if (!doc) return { matchedCount: 0, modifiedCount: 0 };
            if (update.$addToSet && update.$addToSet.permissions) {
                const each = update.$addToSet.permissions.$each || [];
                for (const p of each) {
                    if (!doc.permissions.includes(p)) doc.permissions.push(p);
                }
            }
            if (update.$set) Object.assign(doc, update.$set);
            return { matchedCount: 1, modifiedCount: 1 };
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

function seedKey(overrides = {}) {
    const doc = {
        _id: new ObjectId(),
        userId: 'user-9',
        name: 'Existing key',
        keyHash: 'deadbeef',
        keyPrefix: 'abcd1234',
        permissions: ['read:segments'],
        expiresAt: null,
        createdAt: new Date(),
        lastUsed: null,
        isActive: true,
        isAdminKey: false,
        ...overrides
    };
    mockCollections.apiKeys.docs.push(doc);
    return doc;
}

describe('addPermissionsToKey', () => {
    beforeEach(() => {
        mockCollections.apiKeys.docs.length = 0;
    });

    it('adds write:segments to the owner\'s active key and returns the updated key', async () => {
        const doc = seedKey();
        const updated = await apiKeyService.addPermissionsToKey('user-9', String(doc._id), ['write:segments']);
        expect(updated.permissions).toEqual(['read:segments', 'write:segments']);
        expect(mockCollections.apiKeys.docs[0].permissions).toEqual(['read:segments', 'write:segments']);
        // The credential itself is untouched.
        expect(mockCollections.apiKeys.docs[0].keyHash).toBe('deadbeef');
    });

    it('is idempotent: adding an existing permission changes nothing', async () => {
        const doc = seedKey({ permissions: ['read:segments', 'write:segments'] });
        const updated = await apiKeyService.addPermissionsToKey('user-9', String(doc._id), ['write:segments']);
        expect(updated.permissions).toEqual(['read:segments', 'write:segments']);
    });

    it('returns null for a key owned by someone else', async () => {
        const doc = seedKey();
        await expect(apiKeyService.addPermissionsToKey('user-OTHER', String(doc._id), ['write:segments']))
            .resolves.toBeNull();
        expect(mockCollections.apiKeys.docs[0].permissions).toEqual(['read:segments']);
    });

    it('returns null for an inactive key', async () => {
        const doc = seedKey({ isActive: false });
        await expect(apiKeyService.addPermissionsToKey('user-9', String(doc._id), ['write:segments']))
            .resolves.toBeNull();
    });

    it('returns null for a malformed key ID instead of throwing', async () => {
        await expect(apiKeyService.addPermissionsToKey('user-9', 'not-an-object-id', ['write:segments']))
            .resolves.toBeNull();
    });
});
