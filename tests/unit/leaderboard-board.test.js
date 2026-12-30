const { buildBoardRows, formatContributorId, partnerLabelFor, pseudonymFor } = require('../../src/services/user-service');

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

describe('partnerLabelFor (arm111)', () => {
    it('returns the full partner name without the prefix or truncation', () => {
        expect(partnerLabelFor('partner:mmbento')).toBe('mmbento');
        expect(partnerLabelFor('partner:some-longer-name')).toBe('some-longer-name');
    });
    it('returns null for non-partner identities and empty input', () => {
        expect(partnerLabelFor('dev:9f8e7d6c5b4a3210')).toBeNull();
        expect(partnerLabelFor('635f3e502d3f4aabbccddeeff0011223')).toBeNull();
        expect(partnerLabelFor('partner:')).toBeNull();
        expect(partnerLabelFor('')).toBeNull();
        expect(partnerLabelFor(null)).toBeNull();
    });
});

describe('pseudonymFor', () => {
    it('is deterministic: the same account always gets the same pseudonym', () => {
        const id = 'google-oauth2|106169573405949360708';
        expect(pseudonymFor(id)).toBe(pseudonymFor(id));
        expect(pseudonymFor('635f3e502d3f4aabbccddeeff0011223'))
            .toBe(pseudonymFor('635f3e502d3f4aabbccddeeff0011223'));
        expect(pseudonymFor('dev:9f8e7d6c5b4a3210')).toBe(pseudonymFor('dev:9f8e7d6c5b4a3210'));
    });

    it('renders the AdjectiveNounNumber shape', () => {
        expect(pseudonymFor('google-oauth2|106169573405949360708')).toMatch(/^[A-Z][a-z]+[A-Z][a-z]+\d{2}$/);
        expect(pseudonymFor('635f3e502d3f4aabbccddeeff0011223')).toMatch(/^[A-Z][a-z]+[A-Z][a-z]+\d{2}$/);
    });

    it('gives different pseudonyms to different accounts across a sample', () => {
        const ids = [
            'google-oauth2|106169573405949360708',
            'github|9988776655',
            '635f3e502d3f4aabbccddeeff0011223',
            'aa10f3e502d3f4aabbccddeeff0011223',
            'dev:9f8e7d6c5b4a3210',
            'dev:0123456789abcdef',
            'auth0|5f8d0d55e1b3c80001abcdef',
            'windowslive|000340014B8B2C11',
            'facebook|10223456789012345',
            'apple|001122.33445566778899aabbccddeeff.1122'
        ];
        const names = ids.map(pseudonymFor);
        expect(new Set(names).size).toBe(ids.length);
    });

    it('returns null for an empty identity', () => {
        expect(pseudonymFor('')).toBeNull();
        expect(pseudonymFor(null)).toBeNull();
        expect(pseudonymFor(undefined)).toBeNull();
    });
});
