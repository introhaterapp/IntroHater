
jest.mock('axios');
jest.mock('../../src/repositories/skip.repository', () => ({
    ensureInit: jest.fn().mockResolvedValue(),
    findByFullId: jest.fn().mockResolvedValue(null),
    findBySeriesId: jest.fn().mockResolvedValue([]),
    getRecentSegments: jest.fn().mockResolvedValue([]),
    getContributorBreakdown: jest.fn().mockResolvedValue([]),
    getGlobalStats: jest.fn().mockResolvedValue([{ total: 0 }]),
    addSegment: jest.fn().mockResolvedValue({ start: 10, end: 20, label: 'Intro' }),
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

const fs = require('fs');
const path = require('path');
// Tests that drive the upstream fallback chain exercise the private
// fallback module (src/services/private/fallback.impl.js), which is
// not part of the public repository. They run where the module is
// present; in public CI they are skipped (reads there are local-only
// by design) and the skip shows in the suite output.
const FALLBACK_IMPL_PRESENT = fs.existsSync(path.join(__dirname, '../../src/services/private/fallback.impl.js'));
const itImpl = FALLBACK_IMPL_PRESENT ? it : it.skip;
// Expected upstream endpoints and provenance labels come from the
// loaded upstream configuration, so the assertions stay exact in any
// environment without naming the services in this file.
const UPSTREAM_CFG = require('../../src/config/upstream');

describe('Skip Service', () => {
    let skipService;
    let skipRepository;

    const loadService = async () => {
        jest.resetModules();
        skipRepository = require('../../src/repositories/skip.repository');
        return require('../../src/services/skip-service');
    };

    beforeEach(() => {
        jest.clearAllMocks();
    });

    describe('getSkipSegment', () => {
        it('should return null if no segment found in DB', async () => {
            skipService = await loadService();
            skipRepository.findByFullId.mockResolvedValue(null);

            const result = await skipService.getSkipSegment('tt12345:1:1');
            expect(result).toBeNull();
        });

        it('should return segment from MongoDB if available', async () => {
            skipService = await loadService();
            skipRepository.findByFullId.mockResolvedValue({
                fullId: 'tt12345:1:1',
                segments: [{ start: 10, end: 20, label: 'Intro', verified: true }]
            });

            const result = await skipService.getSkipSegment('tt12345:1:1');
            expect(result).toEqual({ start: 10, end: 20, videoId: 'tt12345:1:1', source: 'community' });
        });

        itImpl('should use ExternalSourceE fallback if not in DB', async () => {
            skipService = await loadService();
            skipRepository.findByFullId.mockResolvedValue(null);

            
            const axiosMock = require('axios');
            axiosMock.get.mockImplementation((url) => {
                if (url.includes('cinemeta')) {
                    return Promise.resolve({ data: { meta: { name: 'Naruto', genre: ['Animation', 'Action'], genres: ['Animation', 'Action'] } } });
                }
                if (url.includes('jikan')) {
                    return Promise.resolve({ data: { data: [{ mal_id: 20, title: 'Naruto', title_english: 'Naruto' }] } });
                }
                if (url.includes('/v2/skip-times/')) {
                    return Promise.resolve({
                        data: {
                            found: true,
                            results: [{ skipType: 'op', interval: { startTime: 100, endTime: 200 } }]
                        }
                    });
                }
                return Promise.reject(new Error('not found'));
            });

            const result = await skipService.getSkipSegment('tt99999:1:1');
            expect(result).toEqual({ start: 100, end: 200, label: 'Intro', videoId: 'tt99999:1:1', source: UPSTREAM_CFG.ANIME_TS.SOURCE });
        });

        itImpl('should use IntroLookup fallback if available', async () => {
            skipService = await loadService();
            skipRepository.findByFullId.mockResolvedValue(null);

            const axiosMock = require('axios');
            axiosMock.get.mockImplementation((url) => {
                if (url.startsWith(UPSTREAM_CFG.INTRO_LOOKUP.BASE_URL + '/intro')) {
                    return Promise.resolve({
                        data: {
                            imdb_id: 'tt77777',
                            season: 1,
                            episode: 1,
                            start_sec: 5,
                            end_sec: 85,
                            start_ms: 5000,
                            end_ms: 85000,
                            confidence: 1,
                            submission_count: 1
                        }
                    });
                }
                return Promise.reject(new Error('not found'));
            });

            const result = await skipService.getSkipSegment('tt77777:1:1');
            expect(result).toEqual({ start: 5, end: 85, label: 'Intro', videoId: 'tt77777:1:1', source: UPSTREAM_CFG.INTRO_LOOKUP.SOURCE });
        });

        itImpl('should correctly map Kitsu ID to MAL and fetch skips', async () => {
            skipService = await loadService();
            skipRepository.findByFullId.mockResolvedValue(null);

            const axiosMock = require('axios');
            axiosMock.get.mockImplementation((url) => {
                if (url.includes('kitsu.io/api/edge/anime/123/mappings')) {
                    return Promise.resolve({
                        data: {
                            data: [{ attributes: { externalId: '456' } }]
                        }
                    });
                }
                if (url.includes('/v2/skip-times/456/1')) {
                    return Promise.resolve({
                        data: {
                            found: true,
                            results: [{ skipType: 'op', interval: { startTime: 10, endTime: 90 } }]
                        }
                    });
                }
                return Promise.reject(new Error('not found'));
            });

            const result = await skipService.getSkipSegment('kitsu:123:1');
            expect(result).toEqual({ start: 10, end: 90, label: 'Intro', videoId: 'kitsu:123:1', source: UPSTREAM_CFG.ANIME_TS.SOURCE });
        });
    });

    describe('getSegments', () => {
        it('should return empty array for non-existent video', async () => {
            skipService = await loadService();
            skipRepository.findByFullId.mockResolvedValue(null);

            const result = await skipService.getSegments('tt00000:1:1');
            expect(result).toEqual([]);
        });

        it('should return segments for existing video', async () => {
            skipService = await loadService();
            skipRepository.findByFullId.mockResolvedValue({
                fullId: 'tt12345:1:1',
                segments: [
                    { start: 10, end: 20, label: 'Intro' },
                    { start: 100, end: 110, label: 'Outro' }
                ]
            });

            const result = await skipService.getSegments('tt12345:1:1');
            expect(result.length).toBe(2);
            expect(result[0].start).toBe(10);
            expect(result[1].start).toBe(100);
        });
    });

    describe('getRecentSegments', () => {
        it('should return recent segments through repository', async () => {
            skipService = await loadService();
            skipRepository.getRecentSegments.mockResolvedValue([
                {
                    videoId: 'tt111:1:1',
                    label: 'Intro',
                    createdAt: '2025-01-02T10:00:00Z',
                    source: 'community'
                }
            ]);

            const result = await skipService.getRecentSegments(10);
            expect(result[0].videoId).toBe('tt111:1:1');
        });
    });

    describe('addSkipSegment', () => {
        it('should add new segment to database', async () => {
            skipService = await loadService();
            skipRepository.findOne.mockResolvedValue(null);
            skipRepository.addSegment.mockResolvedValue({ start: 10, end: 20, label: 'Intro' });

            const result = await skipService.addSkipSegment('tt12345:1:1', 10, 20, 'Intro', 'user123');

            expect(result).not.toBeNull();
            expect(result.start).toBe(10);
            expect(result.end).toBe(20);
        });

        it('should reject invalid times', async () => {
            skipService = await loadService();
            const result = await skipService.addSkipSegment('tt12345:1:1', -5, 20);
            expect(result).toBeNull();
        });

        it('should broadcast the new segment to the live ticker (B-5)', async () => {
            skipService = await loadService();
            const wsTicker = require('../../src/services/ws-ticker');
            wsTicker.broadcast.mockClear();
            skipRepository.findOne.mockResolvedValue(null);
            skipRepository.addSegment.mockResolvedValue({ start: 10, end: 20, label: 'Intro' });

            await skipService.addSkipSegment('tt12345:1:1', 10, 20, 'Intro', 'user123');

            expect(wsTicker.broadcast).toHaveBeenCalledTimes(1);
            expect(wsTicker.broadcast).toHaveBeenCalledWith(
                expect.objectContaining({ videoId: 'tt12345:1:1', label: 'Intro', episode: 'S1E1' })
            );
        });
    });

    describe('getContributorBreakdown', () => {
        it('maps repository group rows to byLabel/total/verified/showsContributed', async () => {
            skipService = await loadService();
            skipRepository.getContributorBreakdown.mockResolvedValue([
                { _id: 'Intro', count: 3, verified: 2, fullIds: ['tt111:1:1', 'tt111:1:2', 'tt222:1:1'] },
                { _id: 'Outro', count: 1, verified: 1, fullIds: ['tt111:1:3'] },
                { _id: 'Credits', count: 2, verified: 0, fullIds: ['tt333', 'tt222:2:1'] }
            ]);

            const result = await skipService.getContributorBreakdown('user123');

            expect(skipRepository.getContributorBreakdown).toHaveBeenCalledWith('user123');
            expect(result.byLabel).toEqual({ Intro: 3, Outro: 1, Credits: 2 });
            expect(result.total).toBe(6);
            expect(result.verified).toBe(3);
            // Distinct series roots: tt111, tt222, tt333
            expect(result.showsContributed).toBe(3);
        });

        it('returns an empty breakdown when the user has no contributions', async () => {
            skipService = await loadService();
            skipRepository.getContributorBreakdown.mockResolvedValue([]);

            const result = await skipService.getContributorBreakdown('ghost');

            expect(result).toEqual({ byLabel: {}, total: 0, verified: 0, showsContributed: 0 });
        });
    });

    describe('getSegmentCount', () => {
        it('should return segment count from repository', async () => {
            skipService = await loadService();
            skipRepository.getGlobalStats.mockResolvedValue([{ total: 1500 }]);

            const count = await skipService.getSegmentCount();
            expect(count).toBe(1500);
        });
    });
});
