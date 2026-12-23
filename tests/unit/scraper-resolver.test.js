// Scraper resolver regression tests (Dec 23, 2026, AIOStreams investigation).
//
// Pins the three behaviors that made IntroHater the slow addon in an
// aggregator chain:
//  1. Built-in scrapers run in parallel, not sequentially (response time
//     must track the slowest upstream, not the sum of all of them).
//  2. Repeat requests for the same episode hit the short-TTL cache
//     instead of re-running the whole upstream chain.
//  3. A custom scraper (e.g. a user's AIOStreams) that fails or returns
//     nothing falls back to the built-in scrapers instead of returning
//     zero streams.

jest.mock('axios');
const axios = require('axios');
const { getAllStreams } = require('../../src/services/scraper-resolver');

const DELAYS = { torrentio: 300, comet: 500, mediafusion: 400 };

function mockUpstreams() {
    axios.get.mockImplementation(async (url) => {
        const name = Object.keys(DELAYS).find(k => url.includes(k));
        if (name) {
            await new Promise(r => setTimeout(r, DELAYS[name]));
            return {
                data: {
                    streams: [{
                        name,
                        title: 'Show.S01E01.1080p.WEB-DL',
                        infoHash: 'a'.repeat(40)
                    }]
                }
            };
        }
        throw new Error(`unexpected url ${url}`);
    });
}

describe('scraper-resolver', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockUpstreams();
    });

    test('built-in scrapers run in parallel', async () => {
        const start = Date.now();
        const streams = await getAllStreams('realdebrid', 'DUMMY', 'series', 'tt1000001:1:1');
        const elapsed = Date.now() - start;
        expect(streams).toHaveLength(3);
        // Sequential would take >= 300+500+400 = 1200ms; parallel ~500ms.
        expect(elapsed).toBeLessThan(1000);
    });

    test('repeat request is served from cache', async () => {
        const first = await getAllStreams('realdebrid', 'DUMMY', 'series', 'tt1000002:1:1');
        expect(first).toHaveLength(3);
        const callsAfterFirst = axios.get.mock.calls.length;
        const second = await getAllStreams('realdebrid', 'DUMMY', 'series', 'tt1000002:1:1');
        expect(second).toHaveLength(3);
        expect(axios.get.mock.calls.length).toBe(callsAfterFirst);
    });

    test('custom scraper failure falls back to built-in scrapers', async () => {
        axios.get.mockImplementation(async (url) => {
            if (url.includes('example.invalid')) {
                throw new Error('timeout of 10000ms exceeded');
            }
            const name = Object.keys(DELAYS).find(k => url.includes(k));
            if (name) {
                return {
                    data: {
                        streams: [{
                            name,
                            title: 'Show.S01E01.1080p.WEB-DL',
                            infoHash: 'b'.repeat(40)
                        }]
                    }
                };
            }
            throw new Error(`unexpected url ${url}`);
        });
        const streams = await getAllStreams(
            'realdebrid', 'DUMMY', 'series', 'tt1000003:1:1',
            'https://example.invalid/manifest.json'
        );
        expect(streams).toHaveLength(3);
    });

    test('custom scraper results are used when it returns streams', async () => {
        axios.get.mockImplementation(async (url) => {
            if (url.includes('aiostreams.example')) {
                return {
                    data: {
                        streams: [{
                            name: '[AIO] Torrentio',
                            title: 'Show.S01E01.1080p.WEB-DL',
                            infoHash: 'c'.repeat(40)
                        }]
                    }
                };
            }
            throw new Error(`unexpected url ${url}`);
        });
        const streams = await getAllStreams(
            'realdebrid', 'DUMMY', 'series', 'tt1000004:1:1',
            'https://aiostreams.example/manifest.json'
        );
        expect(streams).toHaveLength(1);
        expect(streams[0].name).toBe('[AIO] Torrentio');
    });
});
