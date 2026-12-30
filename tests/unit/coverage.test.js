// arm116: the shared coverage derivation and the plausibility
// gate (audit round 2, D1 + D2). Pure module, no mocks: these
// tests pin the bounds the production data was measured against
// (largest real season 89, largest real episode 2526) and the
// exact garbage shapes found in the stores (season 46474,
// episode NaN, episode 0, text seasons).

const {
    MAX_PLAUSIBLE_SEASON,
    MAX_PLAUSIBLE_EPISODE,
    isPlausibleEpisode,
    parseEpisodeKey,
    catalogSegmentTotal,
    computeCoverage
} = require('../../src/utils/coverage');

describe('coverage: plausibility gate', () => {
    test('accepts the plausible range, season 0 included', () => {
        expect(isPlausibleEpisode(0, 1)).toBe(true);
        expect(isPlausibleEpisode(1, 1)).toBe(true);
        expect(isPlausibleEpisode(89, 2526)).toBe(true);
        expect(isPlausibleEpisode(MAX_PLAUSIBLE_SEASON, MAX_PLAUSIBLE_EPISODE)).toBe(true);
    });

    test('refuses the garbage shapes found in the stores', () => {
        expect(isPlausibleEpisode(46474, 11)).toBe(false);
        expect(isPlausibleEpisode(41923, 1)).toBe(false);
        expect(isPlausibleEpisode(6447, 62)).toBe(false);
        expect(isPlausibleEpisode(310, 48)).toBe(false);
        expect(isPlausibleEpisode(106, 10)).toBe(false);
        expect(isPlausibleEpisode(1, 0)).toBe(false);
        expect(isPlausibleEpisode(1, NaN)).toBe(false);
        expect(isPlausibleEpisode(NaN, 1)).toBe(false);
        expect(isPlausibleEpisode(-1, 1)).toBe(false);
        expect(isPlausibleEpisode(1.5, 1)).toBe(false);
        expect(isPlausibleEpisode('1', 1)).toBe(false);
        expect(isPlausibleEpisode(null, null)).toBe(false);
    });

    test('parseEpisodeKey parses only plausible numeric keys', () => {
        expect(parseEpisodeKey('0:12')).toEqual({ season: 0, episode: 12 });
        expect(parseEpisodeKey('3:25')).toEqual({ season: 3, episode: 25 });
        expect(parseEpisodeKey('46474:11')).toBeNull();
        expect(parseEpisodeKey('1:NaN')).toBeNull();
        expect(parseEpisodeKey('1:0')).toBeNull();
        expect(parseEpisodeKey('S3:109')).toBeNull();
        expect(parseEpisodeKey('All:All')).toBeNull();
        expect(parseEpisodeKey("1 Director's Cut:12")).toBeNull();
        expect(parseEpisodeKey('ca:2')).toBeNull();
        expect(parseEpisodeKey('1')).toBeNull();
        expect(parseEpisodeKey('1:2:3')).toBeNull();
        expect(parseEpisodeKey('')).toBeNull();
        expect(parseEpisodeKey(null)).toBeNull();
        expect(parseEpisodeKey(undefined)).toBeNull();
    });
});

describe('coverage: catalogSegmentTotal', () => {
    test('sums baked counts over plausible episodes only', () => {
        const episodes = {
            '1:1': { count: 2 },
            '1:2': { count: 3 },
            '0:1': { count: 1 },
            '46474:11': { count: 5 },
            '1:NaN': { count: 7 }
        };
        expect(catalogSegmentTotal(episodes)).toBe(6);
    });

    test('falls back to the baked segments array when count is absent', () => {
        expect(catalogSegmentTotal({ '1:1': { segments: [{}, {}] } })).toBe(2);
        expect(catalogSegmentTotal({ '1:1': {} })).toBe(0);
        expect(catalogSegmentTotal(null)).toBe(0);
        expect(catalogSegmentTotal(undefined)).toBe(0);
    });
});

describe('coverage: computeCoverage', () => {
    const servingSummary = (keys) => {
        const episodes = {};
        for (const key of keys) {
            episodes[key] = { Intro: { verified: true, community: false, serving: { start: 1, end: 2, votes: 1 } } };
        }
        return { episodes, hasSeriesSkip: false };
    };

    test('unions the catalog and summary key sets', () => {
        const cov = computeCoverage(
            { '1:1': { count: 1 }, '1:2': { count: 1 } },
            servingSummary(['1:1', '2:1'])
        );
        expect(cov).toEqual({ episodesTracked: 3, episodesWithTimings: 2, seasonsCovered: 2, totalSegments: 2 });
    });

    test('implausible keys count for nothing on either side', () => {
        const cov = computeCoverage(
            { '1:1': { count: 1 }, '46474:11': { count: 9 } },
            servingSummary(['46474:11', '1:0'])
        );
        expect(cov).toEqual({ episodesTracked: 1, episodesWithTimings: 0, seasonsCovered: 1, totalSegments: 1 });
    });

    test('an episode with labels but no serving timing is not timed', () => {
        const cov = computeCoverage(
            { '1:1': { count: 2 } },
            { episodes: { '1:1': { Recap: { verified: false, community: true } } }, hasSeriesSkip: false }
        );
        expect(cov.episodesTracked).toBe(1);
        expect(cov.episodesWithTimings).toBe(0);
        expect(cov.totalSegments).toBe(2);
    });

    test('the movie special case: a series-level skip with no episodes counts once', () => {
        const cov = computeCoverage({}, { episodes: {}, hasSeriesSkip: true });
        expect(cov).toEqual({ episodesTracked: 1, episodesWithTimings: 1, seasonsCovered: 0, totalSegments: 0 });
    });

    test('empty inputs are all zeros', () => {
        expect(computeCoverage(null, null)).toEqual({
            episodesTracked: 0, episodesWithTimings: 0, seasonsCovered: 0, totalSegments: 0
        });
        expect(computeCoverage(undefined, undefined).episodesTracked).toBe(0);
    });
});
