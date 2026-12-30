const { buildBoardRows, formatContributorId } = require('../../src/services/user-service');

describe('contributor board rows (arm108)', () => {
    const counts = [
        { userId: 'dev:9f8e7d6c5b4a3210', segments: 127 },
        { userId: '635f3e502d3f4aabbccddeeff0011223', segments: 25 },
        { userId: 'google-oauth2|106169573405949360708', segments: 3 }
    ];
    const docs = [
        { userId: 'dev:9f8e7d6c5b4a3210', votes: 41, displayName: 'devfox' },
        { userId: '635f3e502d3f4aabbccddeeff0011223', votes: 254 },
        { userId: 'voteronly00000000000000000000000aa', votes: 90, displayName: 'Voter Vic' }
    ];

    it('merges store counts with account votes and names', () => {
        const rows = buildBoardRows(counts, docs);
        const dev = rows.find(r => r.userId.startsWith('dev:'));
        expect(dev.segments).toBe(127);
        expect(dev.votes).toBe(41);
        expect(dev.name).toBe('devfox');
        const hex = rows.find(r => r.userId.startsWith('635f'));
        expect(hex.segments).toBe(25);
        expect(hex.votes).toBe(254);
        expect(hex.name).toBeNull();
    });

    it('includes vote-only accounts with an honest zero segment count', () => {
        const rows = buildBoardRows(counts, docs);
        const vic = rows.find(r => r.userId.startsWith('voteronly'));
        expect(vic).toBeTruthy();
        expect(vic.segments).toBe(0);
        expect(vic.votes).toBe(90);
        expect(vic.name).toBe('Voter Vic');
    });

    it('sorts by segments by default with votes as the tiebreak', () => {
        const rows = buildBoardRows(counts, docs);
        expect(rows.map(r => r.segments)).toEqual([127, 25, 3, 0]);
    });

    it('sorts by votes when asked, segments as the tiebreak', () => {
        const rows = buildBoardRows(counts, docs, 'votes');
        expect(rows.map(r => r.votes)).toEqual([254, 90, 41, 0]);
    });
});

describe('formatContributorId', () => {
    it('shortens a debrid hash id like the board always has', () => {
        expect(formatContributorId('635f3e502d3f4aabbccddeeff0011223')).toBe('635f3e50...');
    });
    it('keeps the class prefix on keyed identities', () => {
        expect(formatContributorId('dev:9f8e7d6c5b4a3210')).toBe('dev:9f8e7d6c...');
        expect(formatContributorId('partner:mmbento')).toBe('partner:mmbento...');
    });
    it('shows the numeric tail of an auth subject, not the provider word', () => {
        expect(formatContributorId('google-oauth2|106169573405949360708')).toBe('10616957...');
    });
    it('handles empty input', () => {
        expect(formatContributorId('')).toBe('anonymous');
        expect(formatContributorId(null)).toBe('anonymous');
    });
});
