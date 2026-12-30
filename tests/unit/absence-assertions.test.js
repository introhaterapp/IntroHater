// Episode absence assertions (arm109): submission rules, the
// moderation lifecycle, supersede behavior, the served flags,
// and the reputation tally.
//
// The contract under test (see src/services/absence-assertions.js):
// an assertion lands pending and serves nothing; only a
// moderator-approved assertion flags an episode as confirmed to
// have no segment of a label; a verified segment of that label
// always wins, at write time and at read time.

jest.mock('../../src/repositories/absence.repository', () => ({
    insert: jest.fn(),
    findById: jest.fn(),
    findActive: jest.fn(),
    findPending: jest.fn(),
    findApproved: jest.fn(),
    findApprovedForShow: jest.fn(),
    findResolved: jest.fn(),
    updateStatus: jest.fn(),
    supersede: jest.fn(),
    supersedeSeries: jest.fn()
}));
jest.mock('../../src/repositories/skip.repository', () => ({
    findByFullId: jest.fn()
}));

const absenceRepo = require('../../src/repositories/absence.repository');
const skipRepo = require('../../src/repositories/skip.repository');
const service = require('../../src/services/absence-assertions');
const consensus = require('../../src/services/consensus');

const EP = 'tt0903747:1:1';

beforeEach(() => {
    jest.clearAllMocks();
    absenceRepo.findActive.mockResolvedValue(null);
    absenceRepo.insert.mockImplementation(async (doc) => ({ ...doc, _id: 'a1' }));
    skipRepo.findByFullId.mockResolvedValue(null);
});

describe('normalizeLabel', () => {
    it('canonicalizes the three absence labels and rejects the rest', () => {
        expect(service.normalizeLabel('intro')).toBe('Intro');
        expect(service.normalizeLabel(' Recap ')).toBe('Recap');
        expect(service.normalizeLabel('CREDITS')).toBe('Credits');
        expect(service.normalizeLabel('Preview')).toBeNull();
        expect(service.normalizeLabel('Outro')).toBeNull();
        expect(service.normalizeLabel(42)).toBeNull();
    });
});

describe('submitAbsence', () => {
    it('stores a pending assertion with the submitter identity and provenance', async () => {
        const { assertion } = await service.submitAbsence({ fullId: EP, label: 'intro', userId: 'user-123' });
        expect(assertion).toMatchObject({ fullId: EP, label: 'Intro', status: 'pending', submittedBy: 'user-123', source: 'user-123' });
    });

    it('derives device provenance like segment intake', async () => {
        const { assertion } = await service.submitAbsence({ fullId: EP, label: 'Intro', userId: 'dev:abcdef' });
        expect(assertion.source).toBe('device');
    });

    it('rejects non-episode IDs and unsupported labels', async () => {
        await expect(service.submitAbsence({ fullId: 'tt0903747', label: 'Intro', userId: 'u' }))
            .rejects.toMatchObject({ isValidationError: true });
        await expect(service.submitAbsence({ fullId: EP, label: 'Preview', userId: 'u' }))
            .rejects.toMatchObject({ isValidationError: true });
    });

    it('conflicts on a duplicate live assertion', async () => {
        absenceRepo.findActive.mockResolvedValue({ _id: 'x', status: 'pending' });
        await expect(service.submitAbsence({ fullId: EP, label: 'Intro', userId: 'u' }))
            .resolves.toEqual({ conflict: 'duplicate' });
        expect(absenceRepo.insert).not.toHaveBeenCalled();
    });

    it('conflicts when a verified segment of the label already exists', async () => {
        skipRepo.findByFullId.mockImplementation(async (id) => id === EP
            ? { fullId: EP, segments: [{ label: 'Intro', verified: true, start: 0, end: 90 }] }
            : null);
        await expect(service.submitAbsence({ fullId: EP, label: 'Intro', userId: 'u' }))
            .resolves.toEqual({ conflict: 'verified-exists' });
    });

    it('allows the assertion when only unverified segments exist', async () => {
        skipRepo.findByFullId.mockImplementation(async (id) => id === EP
            ? { fullId: EP, segments: [{ label: 'Intro', verified: false, start: 0, end: 90 }] }
            : null);
        const { assertion } = await service.submitAbsence({ fullId: EP, label: 'Intro', userId: 'u' });
        expect(assertion.status).toBe('pending');
    });

    it('counts a verified series-wide segment as existing', async () => {
        skipRepo.findByFullId.mockImplementation(async (id) => id === 'tt0903747'
            ? { fullId: 'tt0903747', segments: [{ label: 'Credits', verified: true, seriesSkip: true, start: 0, end: 30 }] }
            : null);
        await expect(service.submitAbsence({ fullId: EP, label: 'Credits', userId: 'u' }))
            .resolves.toEqual({ conflict: 'verified-exists' });
    });
});

describe('resolveAbsence', () => {
    it('approves a pending assertion', async () => {
        absenceRepo.findById.mockResolvedValue({ _id: 'a1', fullId: EP, label: 'Intro', status: 'pending' });
        absenceRepo.updateStatus.mockImplementation(async (id, patch) => ({ _id: id, ...patch }));
        const updated = await service.resolveAbsence('a1', 'approve');
        expect(updated.status).toBe('approved');
    });

    it('rejects on delete', async () => {
        absenceRepo.findById.mockResolvedValue({ _id: 'a1', fullId: EP, label: 'Intro', status: 'pending' });
        absenceRepo.updateStatus.mockImplementation(async (id, patch) => ({ _id: id, ...patch }));
        const updated = await service.resolveAbsence('a1', 'delete');
        expect(updated.status).toBe('rejected');
    });

    it('supersedes instead of approving when a verified segment landed meanwhile', async () => {
        absenceRepo.findById.mockResolvedValue({ _id: 'a1', fullId: EP, label: 'Intro', status: 'pending' });
        absenceRepo.updateStatus.mockImplementation(async (id, patch) => ({ _id: id, ...patch }));
        skipRepo.findByFullId.mockImplementation(async (id) => id === EP
            ? { fullId: EP, segments: [{ label: 'Intro', verified: true, start: 0, end: 90 }] }
            : null);
        const updated = await service.resolveAbsence('a1', 'approve');
        expect(updated.status).toBe('superseded');
    });

    it('ignores assertions that are not pending', async () => {
        absenceRepo.findById.mockResolvedValue({ _id: 'a1', status: 'approved' });
        await expect(service.resolveAbsence('a1', 'approve')).resolves.toBeNull();
        expect(absenceRepo.updateStatus).not.toHaveBeenCalled();
    });
});

describe('getApprovedAbsences', () => {
    it('serves approved flags and hides labels a verified segment covers', async () => {
        absenceRepo.findApproved.mockResolvedValue([
            { fullId: EP, label: 'Intro', status: 'approved' },
            { fullId: EP, label: 'Credits', status: 'approved' }
        ]);
        skipRepo.findByFullId.mockImplementation(async (id) => id === EP
            ? { fullId: EP, segments: [{ label: 'Credits', verified: true, start: 0, end: 30 }] }
            : null);
        await expect(service.getApprovedAbsences(EP)).resolves.toEqual({ Intro: true, Recap: false, Credits: false });
    });

    it('answers all-false for non-episode IDs without touching the store', async () => {
        await expect(service.getApprovedAbsences('tt0903747')).resolves.toEqual({ Intro: false, Recap: false, Credits: false });
        expect(absenceRepo.findApproved).not.toHaveBeenCalled();
    });
});

describe('supersedeForSegment', () => {
    it('supersedes episode assertions for episode writes and series assertions for series writes', async () => {
        absenceRepo.supersede.mockResolvedValue(1);
        absenceRepo.supersedeSeries.mockResolvedValue(2);
        await expect(service.supersedeForSegment(EP, 'Intro', 'segment-approved')).resolves.toBe(1);
        expect(absenceRepo.supersede).toHaveBeenCalledWith(EP, 'Intro', 'segment-approved');
        await expect(service.supersedeForSegment('tt0903747', 'Intro', 'segment-approved')).resolves.toBe(2);
        expect(absenceRepo.supersedeSeries).toHaveBeenCalledWith('tt0903747', 'Intro', 'segment-approved');
    });

    it('ignores labels an absence cannot cover and never throws', async () => {
        await expect(service.supersedeForSegment(EP, 'Preview', 'x')).resolves.toBe(0);
        absenceRepo.supersede.mockRejectedValue(new Error('db down'));
        await expect(service.supersedeForSegment(EP, 'Intro', 'x')).resolves.toBe(0);
    });
});

describe('consensus.tallyAbsenceReputation', () => {
    it('counts approved as agreement and rejected or superseded against', () => {
        const tally = consensus.tallyAbsenceReputation([
            { source: 'alice', status: 'approved' },
            { source: 'alice', status: 'approved' },
            { source: 'alice', status: 'rejected' },
            { source: 'bob', status: 'superseded' },
            { source: 'bob', status: 'pending' }
        ]);
        expect(tally).toEqual([
            { source: 'alice', total: 3, agreed: 2, agreement: 0.6667 },
            { source: 'bob', total: 1, agreed: 0, agreement: 0 }
        ]);
    });
});
