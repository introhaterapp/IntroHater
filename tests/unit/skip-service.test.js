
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
            expect(result).toEqual({ start: 10, end: 20, source: 'community' });
        });

        it('should use Aniskip fallback if not in DB', async () => {
            skipService = await loadService();
            skipRepository.findByFullId.mockResolvedValue(null);

            
            const axiosMock = require('axios');
            axiosMock.get.mockImplementation((url) => {
                if (url.includes('cinemeta')) {
                    return Promise.resolve({ data: { meta: { name: 'Naruto' } } });
                }
                if (url.includes('jikan')) {
                    return Promise.resolve({ data: { data: [{ mal_id: 20 }] } });
                }
                if (url.includes('api.aniskip.com')) {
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
            expect(result).toEqual({ start: 100, end: 200, label: 'Intro', source: 'aniskip' });
        });

        it('should use IntroDB fallback if available', async () => {
            skipService = await loadService();
            skipRepository.findByFullId.mockResolvedValue(null);

            const axiosMock = require('axios');
            axiosMock.get.mockImplementation((url) => {
                if (url.includes('api.introdb.app/intro')) {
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
            expect(result).toEqual({ start: 5, end: 85, label: 'Intro', source: 'introdb' });
        });

        it('should correctly map Kitsu ID to MAL and fetch skips', async () => {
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
                if (url.includes('api.aniskip.com/v2/skip-times/456/1')) {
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
            expect(result).toEqual({ start: 10, end: 90, label: 'Intro', source: 'aniskip' });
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

    describe('getAllSegmentsFlat / getSegmentsSince provenance (D)', () => {
        const docs = [
            {
                fullId: 'tt111:1:1',
                segments: [
                    { start: 10, end: 90, label: 'Intro', votes: 1, verified: true, source: 'theintrodb', createdAt: '2026-01-01T00:00:00.000Z' },
                    { start: 2000, end: 2100, label: 'Credits', votes: 0, verified: true, source: 'introdb', createdAt: '2026-01-01T00:00:00.000Z' }
                ]
            },
            {
                fullId: 'tt222:1:1',
                segments: [
                    // Community submission: stored source is the contributor user ID.
                    { start: 5, end: 80, label: 'Intro', votes: 3, verified: false, source: 'user-abc-123', contributors: ['user-abc-123'], createdAt: '2026-06-01T00:00:00.000Z' }
                ]
            }
        ];

        it('includes the external source name in the flat export', async () => {
            skipService = await loadService();
            skipRepository.find.mockResolvedValue(docs);

            const flat = await skipService.getAllSegmentsFlat();
            const byLabel = Object.fromEntries(flat.map(s => [`${s.videoId}:${s.label}`, s.source]));
            expect(byLabel['tt111:1:1:Intro']).toBe('theintrodb');
            expect(byLabel['tt111:1:1:Credits']).toBe('introdb');
        });

        it('never leaks a contributor user ID as the source', async () => {
            skipService = await loadService();
            skipRepository.find.mockResolvedValue(docs);

            const flat = await skipService.getAllSegmentsFlat();
            const community = flat.find(s => s.videoId === 'tt222:1:1');
            expect(community.source).toBe('community');
            expect(JSON.stringify(flat)).not.toContain('user-abc-123');
            expect(community.contributors).toBeUndefined();
        });

        it('carries source through the delta sync as well', async () => {
            skipService = await loadService();
            skipRepository.find.mockResolvedValue(docs);

            const since = await skipService.getSegmentsSince(new Date('2026-03-01T00:00:00.000Z'));
            expect(since).toHaveLength(1);
            expect(since[0].videoId).toBe('tt222:1:1');
            expect(since[0].source).toBe('community');

            const all = await skipService.getSegmentsSince(new Date('2025-01-01T00:00:00.000Z'));
            expect(all.find(s => s.label === 'Intro' && s.videoId === 'tt111:1:1').source).toBe('theintrodb');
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
