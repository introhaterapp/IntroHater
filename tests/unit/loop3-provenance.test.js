// Loop 3 — provenance hygiene: identity-shaped userIds land in
// contributors, never in the public source field.

jest.mock('axios');
jest.mock('../../src/repositories/skip.repository', () => ({
    ensureInit: jest.fn().mockResolvedValue(),
    findByFullId: jest.fn().mockResolvedValue(null),
    findBySeriesId: jest.fn().mockResolvedValue([]),
    getRecentSegments: jest.fn().mockResolvedValue([]),
    getContributorBreakdown: jest.fn().mockResolvedValue([]),
    getGlobalStats: jest.fn().mockResolvedValue([{ total: 0 }]),
    getPendingModeration: jest.fn().mockResolvedValue([]),
    addSegment: jest.fn().mockResolvedValue({}),
    updateSegments: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    findOne: jest.fn().mockResolvedValue(null),
    find: jest.fn().mockResolvedValue([])
}));
jest.mock('../../src/repositories/cache.repository', () => ({
    ensureInit: jest.fn().mockResolvedValue(),
    getCache: jest.fn().mockResolvedValue(null),
    getCacheEntry: jest.fn().mockResolvedValue(null),
    setCache: jest.fn().mockResolvedValue(),
    getCacheSync: jest.fn().mockReturnValue(null)
}));
jest.mock('../../src/services/ws-ticker', () => ({
    broadcast: jest.fn(),
    init: jest.fn(),
    getConnectionCount: jest.fn().mockReturnValue(0),
    close: jest.fn()
}));
jest.mock('../../src/services/catalog', () => ({
    registerShow: jest.fn().mockResolvedValue(),
    bakeShowSegments: jest.fn().mockResolvedValue(),
    getShowByImdbId: jest.fn().mockResolvedValue(null),
    fetchMetadata: jest.fn().mockResolvedValue(null)
}));

describe('Loop 3 — source provenance', () => {
    let skipService;
    let skipRepository;

    beforeEach(() => {
        jest.clearAllMocks();
        jest.resetModules();
        skipRepository = require('../../src/repositories/skip.repository');
        skipService = require('../../src/services/skip-service');
        skipRepository.findOne.mockResolvedValue(null);
    });

    it('a dev: identity is stored as source "device", identity kept in contributors', async () => {
        const seg = await skipService.addSkipSegment('tt0903747:1:1', 10, 90, 'Intro', 'dev:cb2c70cfd002e71e55d6f07cd2caf39a');
        expect(seg.source).toBe('device');
        expect(seg.contributors).toEqual(['dev:cb2c70cfd002e71e55d6f07cd2caf39a']);
    });

    it('a bare 32-hex identity is stored as source "user"', async () => {
        const seg = await skipService.addSkipSegment('tt0903747:1:1', 10, 90, 'Intro', 'b00c203fbacac247fab90b29c9d73f5b');
        expect(seg.source).toBe('user');
        expect(seg.contributors).toEqual(['b00c203fbacac247fab90b29c9d73f5b']);
    });

    it('named sources pass through untouched', async () => {
        const seg = await skipService.addSkipSegment('tt0903747:1:1', 10, 90, 'Intro', 'external-source', true);
        expect(seg.source).toBe('external-source');
    });
});
