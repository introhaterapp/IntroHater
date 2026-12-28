// Loop 6 — auto-moderation: report thresholds, brigade resistance,
// kill switch, circuit breaker, revert. Repositories and Mongo are
// mocked; the rules under test are the amended audit design
// (STAGE3-HELIUM.md).
const mockSkipRepo = { findByFullId: jest.fn(), updateSegments: jest.fn() };
const mockUserRepo = { findByUserId: jest.fn() };
const mockCacheRepo = { getCache: jest.fn(), setCache: jest.fn() };
const mockAuditCol = { insertOne: jest.fn(), findOne: jest.fn(), find: jest.fn() };
const mockEventsCol = { countDocuments: jest.fn() };
const mockMongo = {
    getCollection: jest.fn(async (name) => name === 'moderationAudit' ? mockAuditCol : mockEventsCol)
};
jest.mock('../../src/repositories/skip.repository', () => mockSkipRepo);
jest.mock('../../src/repositories/user.repository', () => mockUserRepo);
jest.mock('../../src/repositories/cache.repository', () => mockCacheRepo);
jest.mock('../../src/services/mongodb', () => mockMongo);

jest.mock('../../src/config/upstream', () => {
    const actual = jest.requireActual('../../src/config/upstream');
    return {
        ...actual,
        SOURCE_TAXONOMY: ['external-source-d', 'external-source-e', 'auto-import', 'external-source-b', 'external-source', 'external-source-c', 'community', 'device', 'api'],
        AUTOMATED_SOURCES: ['external-source', 'importer', 'fallback', 'chapter', 'chapter-bot', 'external-source-c', 'dump', 'external-source-d'],
        TRUSTED_SOURCES: ['external-source-d', 'external-source-e', 'auto-import', 'external-source-b', 'external-source', 'external-source-c']
    };
});
const automod = require('../../src/services/automod');

const AGED = new Date(Date.now() - 30 * 86400000).toISOString();
const YOUNG = new Date(Date.now() - 1 * 86400000).toISOString();

function segWith(reports, extra = {}) {
    return {
        start: 10, end: 40, label: 'Intro', verified: true, source: 'external-source',
        reports: reports.map(by => ({ by, at: AGED })), ...extra
    };
}

beforeEach(() => {
    jest.clearAllMocks();
    automod._resetBreaker();
    delete process.env.AUTOMOD_DISABLED;
    mockCacheRepo.getCache.mockResolvedValue(null);
    mockUserRepo.findByUserId.mockImplementation(async (id) =>
        id.includes('young') ? { firstSeen: YOUNG } : { firstSeen: AGED });
    mockEventsCol.countDocuments.mockResolvedValue(10);
    mockAuditCol.insertOne.mockResolvedValue({});
    mockSkipRepo.updateSegments.mockResolvedValue(true);
});

describe('evaluateSegment thresholds', () => {
    test('demotes an automated verified segment at 3 aged reports + rate', async () => {
        const seg = segWith(['rd:a', 'rd:b', 'rd:c']);
        mockSkipRepo.findByFullId.mockResolvedValue({ fullId: 'tt1:1:1', segments: [seg] });
        const r = await automod.evaluateSegment('tt1:1:1', 0);
        expect(r.action).toBe('demote');
        expect(seg.verified).toBe(false);
        expect(seg.autoRuleId).toBe('report-demote-automated');
        expect(mockAuditCol.insertOne).toHaveBeenCalledWith(
            expect.objectContaining({ action: 'demote', ruleId: 'report-demote-automated', reports: 3 }));
    });

    test('demotes a human verified segment at 2 aged reports', async () => {
        const seg = segWith(['rd:a', 'rd:b'], { source: 'user' });
        mockSkipRepo.findByFullId.mockResolvedValue({ fullId: 'tt1:1:1', segments: [seg] });
        mockEventsCol.countDocuments.mockResolvedValue(5);
        const r = await automod.evaluateSegment('tt1:1:1', 0);
        expect(r.action).toBe('demote');
        expect(seg.autoRuleId).toBe('report-demote-human');
    });

    test('hard-hides at 5 aged reports + rate >= 0.30', async () => {
        const seg = segWith(['rd:a', 'rd:b', 'rd:c', 'rd:d', 'rd:e']);
        mockSkipRepo.findByFullId.mockResolvedValue({ fullId: 'tt1:1:1', segments: [seg] });
        const r = await automod.evaluateSegment('tt1:1:1', 0);
        expect(r.action).toBe('quarantine');
        expect(seg.quarantined).toBe(true);
    });

    test('rate gate: many plays means no action despite 3 reports', async () => {
        const seg = segWith(['rd:a', 'rd:b', 'rd:c']);
        mockSkipRepo.findByFullId.mockResolvedValue({ fullId: 'tt1:1:1', segments: [seg] });
        mockEventsCol.countDocuments.mockResolvedValue(1000);
        expect(await automod.evaluateSegment('tt1:1:1', 0)).toBeNull();
        expect(seg.verified).toBe(true);
    });

    test('young and dev:* reporters never count', async () => {
        const seg = segWith(['rd:young1', 'dev:abc123', 'rd:young2']);
        mockSkipRepo.findByFullId.mockResolvedValue({ fullId: 'tt1:1:1', segments: [seg] });
        expect(await automod.evaluateSegment('tt1:1:1', 0)).toBeNull();
    });

    test('the same reporter listed twice counts once', async () => {
        const seg = segWith(['rd:a', 'rd:a', 'rd:b'], { source: 'user' });
        seg.reports.push({ by: 'rd:a', at: AGED });
        mockSkipRepo.findByFullId.mockResolvedValue({ fullId: 'tt1:1:1', segments: [seg] });
        mockEventsCol.countDocuments.mockResolvedValue(5);
        const r = await automod.evaluateSegment('tt1:1:1', 0);
        // only 2 unique eligible reporters: rd:a + rd:b — human demote at >= 2 fires
        expect(r.action).toBe('demote');
        expect(mockAuditCol.insertOne).toHaveBeenCalledWith(expect.objectContaining({ reports: 2 }));
    });

    test('env kill switch disables evaluation', async () => {
        process.env.AUTOMOD_DISABLED = 'true';
        const seg = segWith(['rd:a', 'rd:b', 'rd:c', 'rd:d', 'rd:e']);
        mockSkipRepo.findByFullId.mockResolvedValue({ fullId: 'tt1:1:1', segments: [seg] });
        expect(await automod.evaluateSegment('tt1:1:1', 0)).toBeNull();
        expect(mockSkipRepo.findByFullId).not.toHaveBeenCalled();
    });

    test('config kill switch disables evaluation', async () => {
        mockCacheRepo.getCache.mockResolvedValue({ disabled: true });
        const seg = segWith(['rd:a', 'rd:b', 'rd:c']);
        mockSkipRepo.findByFullId.mockResolvedValue({ fullId: 'tt1:1:1', segments: [seg] });
        expect(await automod.evaluateSegment('tt1:1:1', 0)).toBeNull();
    });
});

describe('revert', () => {
    test('restores the before-image and appends a revert entry', async () => {
        const { ObjectId } = require('mongodb');
        const id = new ObjectId();
        const seg = { start: 10, end: 40, label: 'Intro', verified: false, quarantined: true, source: 'external-source', autoRuleId: 'report-hide', autoActedAt: AGED };
        mockAuditCol.findOne
            .mockResolvedValueOnce({ _id: id, action: 'quarantine', ruleId: 'report-hide', fullId: 'tt1:1:1', segmentKey: automod.segmentKey('tt1:1:1', seg), segmentIndex: 0, before: { verified: true, quarantined: false } })
            .mockResolvedValueOnce(null); // no prior revert
        mockSkipRepo.findByFullId.mockResolvedValue({ fullId: 'tt1:1:1', segments: [seg] });
        const r = await automod.revert(id.toString(), 'admin');
        expect(r.ok).toBe(true);
        expect(seg.verified).toBe(true);
        expect(seg.quarantined).toBeUndefined();
        expect(seg.autoRuleId).toBeUndefined();
        expect(mockAuditCol.insertOne).toHaveBeenCalledWith(expect.objectContaining({ action: 'revert' }));
    });

    test('a second revert is refused', async () => {
        const { ObjectId } = require('mongodb');
        const id = new ObjectId();
        mockAuditCol.findOne
            .mockResolvedValueOnce({ _id: id, action: 'demote', ruleId: 'r', fullId: 'tt1:1:1', segmentKey: 'x', segmentIndex: 0, before: { verified: true, quarantined: false } })
            .mockResolvedValueOnce({ action: 'revert' });
        const r = await automod.revert(id.toString(), 'admin');
        expect(r.ok).toBe(false);
        expect(r.error).toMatch(/already reverted/);
    });
});
