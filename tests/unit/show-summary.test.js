// Per-show segment summaries: the episodes route's fold, baked
// ahead of time so a cold read stops aggregating the whole skips
// collection. These tests pin the three fold sources to each
// other (live rows, stored summary, one episode's raw segments),
// the visibility rule the raw fold shares with the aggregation,
// and the repository write hook that keeps summaries fresh.

const {
    foldShowSegmentRows,
    mapsFromSegmentSummary,
    summarizeEpisodeSegments
} = require('../../src/utils/segment-summary');

const mockCollection = {
    createIndex: jest.fn(async () => 'ok'),
    aggregate: jest.fn(),
    updateOne: jest.fn(async () => ({ acknowledged: true, matchedCount: 1, modifiedCount: 1 })),
    findOne: jest.fn(async () => null),
    replaceOne: jest.fn(async () => ({ acknowledged: true })),
};

jest.mock('../../src/services/mongodb', () => ({
    getCollection: jest.fn(async () => mockCollection),
}));

const skipRepository = require('../../src/repositories/skip.repository');
const segmentSummaryRepository = require('../../src/repositories/segment-summary.repository');

const ROWS = [
    // Episode 1:1 — verified Intro with two candidates (most
    // votes serves), an unverified community Recap, a verified
    // Credits from a non-community source.
    { videoId: 'tt0000001:1:1', label: 'Intro', start: 10, end: 100, votes: 2, verified: true, source: 'theintrodb' },
    { videoId: 'tt0000001:1:1', label: 'Intro', start: 12, end: 105, votes: 5, verified: true, source: 'theintrodb' },
    { videoId: 'tt0000001:1:1', label: 'Recap', start: 0, end: 30, votes: 1, verified: false, source: 'user' },
    { videoId: 'tt0000001:1:1', label: 'Credits', start: 1300, end: 1400, votes: 0, verified: true, source: 'skipdb' },
    // Episode 1:2 — a lone unverified segment with no source
    // (null source counts as community, as it always has).
    { videoId: 'tt0000001:1:2', label: 'Intro', start: 0, end: 90, votes: 0, verified: false, source: null },
    // The bare show doc's rows never key an episode.
    { videoId: 'tt0000001', label: 'Intro', start: 0, end: 60, votes: 9, verified: true, source: 'user' },
];

function normalize({ byEpisode, servingByEpisode }) {
    const out = {};
    for (const videoId of [...byEpisode.keys()].sort()) {
        const labels = {};
        for (const label of [...byEpisode.get(videoId).keys()].sort()) {
            const st = byEpisode.get(videoId).get(label);
            const entry = { verified: st.verified, community: st.community, any: st.any };
            const sv = servingByEpisode.get(videoId) && servingByEpisode.get(videoId).get(label);
            if (sv) entry.serving = sv;
            labels[label] = entry;
        }
        out[videoId] = labels;
    }
    return out;
}

describe('segment summary folds', () => {
    it('foldShowSegmentRows computes statuses and the serving pick', () => {
        const { byEpisode, servingByEpisode } = foldShowSegmentRows(ROWS);
        const ep1 = byEpisode.get('tt0000001:1:1');
        expect(ep1.get('Intro')).toEqual({ verified: true, community: false, any: true });
        expect(ep1.get('Recap')).toEqual({ verified: false, community: true, any: true });
        expect(ep1.get('Credits')).toEqual({ verified: true, community: false, any: true });
        // Most votes among verified serves; the 2-vote timing loses.
        expect(servingByEpisode.get('tt0000001:1:1').get('Intro')).toEqual({ start: 12, end: 105, votes: 5 });
        expect(servingByEpisode.get('tt0000001:1:1').get('Credits')).toEqual({ start: 1300, end: 1400, votes: 0 });
        // Unverified labels never serve.
        expect(servingByEpisode.get('tt0000001:1:1').has('Recap')).toBe(false);
        const ep2 = byEpisode.get('tt0000001:1:2');
        expect(ep2.get('Intro')).toEqual({ verified: false, community: true, any: true });
    });

    it('mapsFromSegmentSummary reproduces the live-rows fold exactly', () => {
        const summary = {
            imdbId: 'tt0000001',
            complete: true,
            episodes: {
                '1:1': {
                    Intro: { verified: true, community: false, serving: { start: 12, end: 105, votes: 5 } },
                    Recap: { verified: false, community: true },
                    Credits: { verified: true, community: false, serving: { start: 1300, end: 1400, votes: 0 } }
                },
                '1:2': {
                    Intro: { verified: false, community: true }
                }
            }
        };
        const fromRows = normalize(foldShowSegmentRows(ROWS.filter(r => r.videoId !== 'tt0000001')));
        const fromSummary = normalize(mapsFromSegmentSummary('tt0000001', summary));
        expect(fromSummary).toEqual(fromRows);
    });

    it('summarizeEpisodeSegments reaches the same entry as the rows fold for one episode', () => {
        const raw = [
            { label: 'Intro', start: 10, end: 100, votes: 2, verified: true, source: 'theintrodb' },
            { label: 'Intro', start: 12, end: 105, votes: 5, verified: true, source: 'theintrodb' },
            { label: 'Recap', start: 0, end: 30, votes: 1, verified: false, source: 'user' },
            { label: 'Credits', start: 1300, end: 1400, votes: 0, verified: true, source: 'skipdb' },
        ];
        expect(summarizeEpisodeSegments(raw)).toEqual({
            Intro: { verified: true, community: false, serving: { start: 12, end: 105, votes: 5 } },
            Recap: { verified: false, community: true },
            Credits: { verified: true, community: false, serving: { start: 1300, end: 1400, votes: 0 } }
        });
    });

    it('summarizeEpisodeSegments applies the aggregation visibility rule to raw segments', () => {
        const raw = [
            { label: 'Intro', start: 0, end: 90, votes: 3, verified: true, source: 'user' },
            // Tombstone present at all (even null) means deleted.
            { label: 'Recap', start: 0, end: 30, votes: 0, verified: true, source: 'user', deletedAt: null },
            { label: 'Credits', start: 1300, end: 1400, votes: 0, verified: true, source: 'user', deletedAt: '2026-01-01T00:00:00.000Z' },
            { label: 'Preview', start: 1400, end: 1450, votes: 0, verified: true, source: 'user', held: true },
            { label: 'Outro', start: 1400, end: 1500, votes: 0, verified: true, source: 'user', heldSeries: true },
            { label: 'Preview', start: 1400, end: 1450, votes: 0, verified: true, source: 'user', quarantined: true },
        ];
        const entry = summarizeEpisodeSegments(raw);
        expect(Object.keys(entry)).toEqual(['Intro']);
        // Explicit false flags stay visible ($ne: true semantics).
        const entry2 = summarizeEpisodeSegments([
            { label: 'Intro', start: 0, end: 90, votes: 0, verified: false, source: 'user', held: false, quarantined: false }
        ]);
        expect(entry2.Intro).toEqual({ verified: false, community: true });
    });
});

describe('skip repository write hook', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        skipRepository.collection = null;
        skipRepository.indicesCreated = false;
        skipRepository.onSegmentsWritten = undefined;
        mockCollection.updateOne.mockResolvedValue({ acknowledged: true, matchedCount: 1, modifiedCount: 1 });
    });

    it('updateSegments notifies the registered callback with the fullId', async () => {
        const cb = jest.fn();
        skipRepository.onSegmentsWritten = cb;
        await skipRepository.updateSegments('tt0000001:1:1', []);
        expect(cb).toHaveBeenCalledTimes(1);
        expect(cb).toHaveBeenCalledWith('tt0000001:1:1');
    });

    it('addSegment notifies the registered callback with the fullId', async () => {
        const cb = jest.fn();
        skipRepository.onSegmentsWritten = cb;
        await skipRepository.addSegment('tt0000001:1:1', { start: 0, end: 90, label: 'Intro' });
        expect(cb).toHaveBeenCalledWith('tt0000001:1:1');
    });

    it('a throwing callback never fails the write', async () => {
        skipRepository.onSegmentsWritten = () => { throw new Error('summary down'); };
        await expect(skipRepository.updateSegments('tt0000001:1:1', [])).resolves.toBeDefined();
    });

    it('writes succeed with no callback registered', async () => {
        await expect(skipRepository.updateSegments('tt0000001:1:1', [])).resolves.toBeDefined();
    });
});

describe('segment summary repository', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        segmentSummaryRepository.collection = null;
        segmentSummaryRepository.indicesCreated = false;
        segmentSummaryRepository.cache.clear();
        mockCollection.updateOne.mockResolvedValue({ acknowledged: true, matchedCount: 1 });
        mockCollection.replaceOne.mockResolvedValue({ acknowledged: true });
    });

    it('setEpisode sets one episode entry without upserting (no partial summaries)', async () => {
        await segmentSummaryRepository.setEpisode('tt0000001', '1:1', { Intro: { verified: true, community: false } });
        expect(mockCollection.updateOne).toHaveBeenCalledTimes(1);
        const [query, update, options] = mockCollection.updateOne.mock.calls[0];
        expect(query).toEqual({ imdbId: 'tt0000001' });
        expect(Object.keys(update.$set)).toContain('episodes.1:1');
        expect(update.$set['episodes.1:1']).toEqual({ Intro: { verified: true, community: false } });
        // No upsert option: an episode refresh must not create a
        // summary doc the routes could mistake for a full build.
        expect(options || {}).not.toHaveProperty('upsert');
    });

    it('upsertSummary replaces the whole doc with upsert (full builds only)', async () => {
        await segmentSummaryRepository.upsertSummary('tt0000001', { complete: true, episodes: {} });
        expect(mockCollection.replaceOne).toHaveBeenCalledTimes(1);
        const [query, doc, options] = mockCollection.replaceOne.mock.calls[0];
        expect(query).toEqual({ imdbId: 'tt0000001' });
        expect(doc).toEqual({ imdbId: 'tt0000001', complete: true, episodes: {} });
        expect(options).toEqual({ upsert: true });
    });
});
