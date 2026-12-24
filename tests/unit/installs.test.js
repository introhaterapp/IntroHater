// Install-token analytics (Analytics Addition 3): token shape,
// flag gating, throttled upserts, request capture, and the admin
// stats read. MongoDB is mocked with an in-memory collection that
// applies the same upsert semantics the service relies on.

const docs = new Map(); // token -> doc

const mockInstallsCollection = {
    createIndex: jest.fn(async () => ({})),
    updateOne: jest.fn(async (filter, update, opts) => {
        const existing = docs.get(filter.token);
        if (!existing) {
            if (!opts || !opts.upsert) return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
            docs.set(filter.token, { ...update.$setOnInsert, ...update.$set });
            return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
        }
        docs.set(filter.token, { ...existing, ...update.$set });
        return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
    }),
    countDocuments: jest.fn(async (filter) => {
        const all = [...docs.values()];
        if (filter && filter.lastSeen && filter.lastSeen.$gte) {
            return all.filter(d => d.lastSeen >= filter.lastSeen.$gte).length;
        }
        return all.length;
    }),
    aggregate: jest.fn((pipeline) => ({
        toArray: async () => {
            const group = pipeline[0].$group;
            const weekAgo = group.weeklyActive.$sum.$cond[0].$gte[1];
            const byClient = new Map();
            for (const d of docs.values()) {
                const row = byClient.get(d.client) || { _id: d.client, installs: 0, weeklyActive: 0 };
                row.installs += 1;
                if (d.lastSeen >= weekAgo) row.weeklyActive += 1;
                byClient.set(d.client, row);
            }
            return [...byClient.values()].sort((a, b) => b.installs - a.installs);
        }
    }))
};

jest.mock('../../src/services/mongodb', () => ({
    getCollection: jest.fn(async (name) => (name === 'installs' ? mockInstallsCollection : null))
}));

const installs = require('../../src/services/installs');

const TOKEN_A = 'a'.repeat(32);
const TOKEN_B = '0123456789abcdef'.repeat(2);

async function settle() {
    // touch() writes fire-and-forget; let the microtask + mongo mock land.
    await new Promise(r => setTimeout(r, 10));
}

beforeEach(() => {
    docs.clear();
    installs._resetThrottle();
    jest.clearAllMocks();
    process.env.INSTALL_TOKENS = 'true';
});

afterAll(() => {
    delete process.env.INSTALL_TOKENS;
});

describe('installs token shape', () => {
    it('accepts exactly 32 lowercase hex chars', () => {
        expect(installs.isValidToken(TOKEN_A)).toBe(true);
        expect(installs.isValidToken(TOKEN_B)).toBe(true);
        expect(installs.isValidToken('A'.repeat(32))).toBe(false);
        expect(installs.isValidToken('a'.repeat(31))).toBe(false);
        expect(installs.isValidToken('a'.repeat(33))).toBe(false);
        expect(installs.isValidToken('g'.repeat(32))).toBe(false);
        expect(installs.isValidToken(null)).toBe(false);
        expect(installs.isValidToken(42)).toBe(false);
    });

    it('generates valid, distinct tokens', () => {
        const a = installs.generateToken();
        const b = installs.generateToken();
        expect(installs.isValidToken(a)).toBe(true);
        expect(installs.isValidToken(b)).toBe(true);
        expect(a).not.toBe(b);
    });
});

describe('installs touch', () => {
    it('does nothing while the flag is off', async () => {
        process.env.INSTALL_TOKENS = 'false';
        expect(installs.touch(TOKEN_A, 'stremio')).toBe(false);
        await settle();
        expect(mockInstallsCollection.updateOne).not.toHaveBeenCalled();
        expect(docs.size).toBe(0);
    });

    it('rejects malformed tokens', async () => {
        expect(installs.touch('not-a-token', 'stremio')).toBe(false);
        expect(installs.touch('', 'stremio')).toBe(false);
        await settle();
        expect(docs.size).toBe(0);
    });

    it('upserts firstSeen once and advances lastSeen on later sightings', async () => {
        expect(installs.touch(TOKEN_A, 'stremio')).toBe(true);
        await settle();
        expect(docs.size).toBe(1);
        const first = docs.get(TOKEN_A);
        expect(first.client).toBe('stremio');
        expect(first.firstSeen).toBeInstanceOf(Date);
        expect(first.lastSeen).toBeInstanceOf(Date);

        installs._resetThrottle();
        const before = Date.now();
        expect(installs.touch(TOKEN_A, 'stremio')).toBe(true);
        await settle();
        const after = docs.get(TOKEN_A);
        expect(after.firstSeen.getTime()).toBe(first.firstSeen.getTime());
        expect(after.lastSeen.getTime()).toBeGreaterThanOrEqual(before);
    });

    it('throttles repeat sightings inside the hour', async () => {
        expect(installs.touch(TOKEN_A, 'extension')).toBe(true);
        expect(installs.touch(TOKEN_A, 'extension')).toBe(false);
        await settle();
        expect(mockInstallsCollection.updateOne).toHaveBeenCalledTimes(1);
    });

    it('collapses an unrecognized client to unknown', async () => {
        expect(installs.touch(TOKEN_A, 'smart-fridge')).toBe(true);
        await settle();
        expect(docs.get(TOKEN_A).client).toBe('unknown');
    });
});

describe('installs captureFromRequest', () => {
    it('reads the ?it= query parameter and derives the stremio client', async () => {
        installs.captureFromRequest({
            query: { it: TOKEN_A },
            headers: { 'user-agent': 'Stremio/4.4' },
            path: '/t/someconfigtoken/manifest.json'
        });
        await settle();
        expect(docs.get(TOKEN_A)).toBeDefined();
        expect(docs.get(TOKEN_A).client).toBe('stremio');
    });

    it('reads the X-IH-Install-Token header', async () => {
        installs.captureFromRequest({
            query: {},
            headers: { 'x-ih-install-token': TOKEN_B, 'user-agent': 'Emby/4.9' },
            path: '/api/v1/segments/tt0903747:1:1'
        });
        await settle();
        expect(docs.get(TOKEN_B)).toBeDefined();
        expect(docs.get(TOKEN_B).client).toBe('emby');
    });

    it('ignores requests without a well-formed token', async () => {
        installs.captureFromRequest({ query: { it: 'zzz' }, headers: {}, path: '/' });
        installs.captureFromRequest({ query: {}, headers: {}, path: '/' });
        installs.captureFromRequest(null);
        await settle();
        expect(docs.size).toBe(0);
    });
});

describe('installs getInstallStats', () => {
    it('reports totals, weekly actives, and a per-client split', async () => {
        const now = new Date();
        const longAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        docs.set(TOKEN_A, { token: TOKEN_A, client: 'stremio', firstSeen: longAgo, lastSeen: now });
        docs.set(TOKEN_B, { token: TOKEN_B, client: 'extension', firstSeen: longAgo, lastSeen: longAgo });
        const stats = await installs.getInstallStats();
        expect(stats.total).toBe(2);
        expect(stats.weeklyActive).toBe(1);
        expect(stats.byClient).toEqual(expect.arrayContaining([
            { client: 'stremio', installs: 1, weeklyActive: 1 },
            { client: 'extension', installs: 1, weeklyActive: 0 }
        ]));
    });

    it('reports zeros while the flag is off', async () => {
        process.env.INSTALL_TOKENS = 'false';
        await expect(installs.getInstallStats()).resolves.toEqual({ total: 0, weeklyActive: 0, byClient: [] });
    });
});
