// Show universe: the pure dataset build (Wikidata rows merged
// per item, strict ID indexes), the SPARQL set shapes, and the
// in-memory lifecycle (refresh floor, previous build kept on
// failure, kill switch).
//
// The contract under test (see src/services/show-universe.js):
// the universe lives in memory only; a provider or IMDb ID
// claimed by records that disagree about the show's IMDb
// identity resolves for nobody; everything else about a lookup
// is a plain map hit or miss.

jest.mock('axios');

let axios;

function binding(fields) {
    const out = {};
    for (const [k, v] of Object.entries(fields)) {
        if (v !== undefined && v !== null) out[k] = { type: 'literal', value: String(v) };
    }
    return out;
}

function sparqlResponse(bindings) {
    return { data: { results: { bindings } } };
}

// Breaking Bad arrives in both provider sets under one item.
const BB_TMDB_SET = [
    binding({ item: 'http://www.wikidata.org/entity/Q83495', imdb: 'tt0903747', tmdb: 1396, tvdb: 81189, inception: '2008-01-20T00:00:00Z', itemLabel: 'Breaking Bad' })
];
// The same item again from the TVDB set (merge by item), plus a
// TVDB-only show.
const BB_TVDB_SET = [
    binding({ item: 'http://www.wikidata.org/entity/Q83495', imdb: 'tt0903747', tmdb: 1396, tvdb: 81189, inception: '2008-01-20T00:00:00Z', itemLabel: 'Breaking Bad' }),
    binding({ item: 'http://www.wikidata.org/entity/Q2000001', tvdb: 999001, inception: '1999-05-01T00:00:00Z', itemLabel: 'Tvdb Only Show' })
];
// An IMDb-only series, plus an ambiguous pair: two items claim
// TMDB 777001 with different IMDb IDs.
const IMDB_SET = [
    binding({ item: 'http://www.wikidata.org/entity/Q2000002', imdb: 'tt0000010', inception: '1975-03-01T00:00:00Z', itemLabel: 'Imdb Only Show' }),
    binding({ item: 'http://www.wikidata.org/entity/Q2000003', imdb: 'tt0000011', tmdb: 777001, itemLabel: 'Ambiguous One' }),
    binding({ item: 'http://www.wikidata.org/entity/Q2000004', imdb: 'tt0000012', tmdb: 777001, itemLabel: 'Ambiguous Two' })
];

let service;

beforeEach(() => {
    jest.resetModules();
    delete process.env.SHOW_UNIVERSE;
    process.env.SHOW_UNIVERSE_MIN_RECORDS = '4';
    axios = require('axios');
    service = require('../../src/services/show-universe');
});

afterEach(() => {
    delete process.env.SHOW_UNIVERSE_MIN_RECORDS;
});

describe('buildRecords', () => {
    const sets = [
        [{ item: 'Q1', imdbId: 'tt0903747', tmdbId: '1396', tvdbId: '81189', title: 'Breaking Bad', inception: '2008-01-20T00:00:00Z' }],
        [{ item: 'Q1', imdbId: 'tt0903747', tmdbId: '1396', tvdbId: '81189', title: 'Breaking Bad', inception: '2008-01-20T00:00:00Z' },
         { item: 'Q2', imdbId: null, tmdbId: null, tvdbId: '999001', title: 'Tvdb Only Show', inception: '1999-05-01T00:00:00Z' }],
        [{ item: 'Q3', imdbId: 'tt0000010', tmdbId: null, tvdbId: null, title: 'Imdb Only Show', inception: '1975-03-01T00:00:00Z' },
         { item: 'Q4', imdbId: 'tt0000011', tmdbId: '777001', tvdbId: null, title: 'Ambiguous One', inception: null },
         { item: 'Q5', imdbId: 'tt0000012', tmdbId: '777001', tvdbId: null, title: 'Ambiguous Two', inception: null }]
    ];

    test('merges rows per Wikidata item into one record', () => {
        const { records, byImdb } = service.buildRecords(sets);
        expect(records).toHaveLength(5);
        const bb = byImdb.get('tt0903747');
        expect(bb).toMatchObject({ imdbId: 'tt0903747', tmdbId: 1396, tvdbId: 81189, title: 'Breaking Bad', year: 2008 });
    });

    test('indexes every carried ID form', () => {
        const { byImdb, byTmdb, byTvdb } = service.buildRecords(sets);
        expect(byTmdb.get(1396).imdbId).toBe('tt0903747');
        expect(byTvdb.get(81189).imdbId).toBe('tt0903747');
        expect(byTvdb.get(999001).title).toBe('Tvdb Only Show');
        expect(byImdb.get('tt0000010').title).toBe('Imdb Only Show');
    });

    test('an ID claimed by records that disagree on IMDb resolves for nobody', () => {
        const { byTmdb, byImdb } = service.buildRecords(sets);
        expect(byTmdb.has(777001)).toBe(false);
        // The items themselves stay reachable by their IMDb IDs.
        expect(byImdb.get('tt0000011').title).toBe('Ambiguous One');
        expect(byImdb.get('tt0000012').title).toBe('Ambiguous Two');
    });

    test('an item whose rows disagree about one of its IDs keeps the record with that ID blank', () => {
        const { records, byImdb } = service.buildRecords([
            [{ item: 'Q9', imdbId: 'tt0000020', tmdbId: '555', tvdbId: null, title: 'Split Claim', inception: null },
             { item: 'Q9', imdbId: 'tt0000021', tmdbId: '555', tvdbId: null, title: 'Split Claim', inception: null }]
        ]);
        expect(records).toHaveLength(1);
        expect(records[0].imdbId).toBeNull();
        expect(records[0].tmdbId).toBe(555);
        expect(byImdb.size).toBe(0);
    });

    test('drops rows with no usable identity and malformed IDs', () => {
        const { records } = service.buildRecords([
            [{ item: 'Q10', imdbId: 'not-an-id', tmdbId: 'x', tvdbId: null, title: 'Junk', inception: null },
             { item: '', imdbId: 'tt0000030', tmdbId: null, tvdbId: null, title: 'No Item', inception: null }]
        ]);
        expect(records).toHaveLength(0);
    });
});

describe('yearOf', () => {
    test('extracts plausible years only', () => {
        expect(service.yearOf('2008-01-20T00:00:00Z')).toBe(2008);
        expect(service.yearOf('1975')).toBe(1975);
        expect(service.yearOf('-0500-01-01T00:00:00Z')).toBeNull();
        expect(service.yearOf(null)).toBeNull();
        expect(service.yearOf('unknown')).toBeNull();
    });
});

describe('sparqlFor', () => {
    test('provider sets anchor on their property and pull labels and inception', () => {
        const q = service.sparqlFor({ property: 'P4983' });
        expect(q).toContain('wdt:P4983');
        expect(q).toContain('wikibase:label');
        expect(q).toContain('P571');
    });

    test('the IMDb set requires the TV-series class and excludes provider-ID items', () => {
        const q = service.sparqlFor({ property: null });
        expect(q).toContain('wd:Q5398426');
        expect(q).toContain('FILTER NOT EXISTS { ?item wdt:P4983');
        expect(q).toContain('FILTER NOT EXISTS { ?item wdt:P4835');
    });
});

describe('refresh lifecycle', () => {
    function mockSparql() {
        axios.get.mockImplementation(async (url, opts) => {
            const q = opts.params.query;
            if (q.includes('wdt:P4983 ?anchor')) return sparqlResponse(BB_TMDB_SET);
            if (q.includes('wdt:P4835 ?anchor')) return sparqlResponse(BB_TVDB_SET);
            return sparqlResponse(IMDB_SET);
        });
    }

    test('a successful refresh serves lookups from memory', async () => {
        mockSparql();
        await service.refresh();
        expect(service.getByImdb('tt0903747')).toMatchObject({ title: 'Breaking Bad', year: 2008 });
        expect(service.getByTmdb(1396).imdbId).toBe('tt0903747');
        expect(service.getByTvdb(999001).title).toBe('Tvdb Only Show');
        expect(service.getByTmdb(777001)).toBeNull();
        const stats = service.getStats();
        expect(stats.built).toBe(true);
        expect(stats.total).toBe(5);
    });

    test('a failed refresh keeps the previous build', async () => {
        mockSparql();
        await service.refresh();
        axios.get.mockRejectedValue(new Error('wikidata down'));
        await expect(service.refresh()).rejects.toThrow('wikidata down');
        expect(service.getByImdb('tt0903747')).toMatchObject({ title: 'Breaking Bad' });
    });

    test('a below-floor refresh keeps the previous build', async () => {
        mockSparql();
        await service.refresh();
        axios.get.mockResolvedValue(sparqlResponse([]));
        await expect(service.refresh()).rejects.toThrow('below the 4 floor');
        expect(service.getStats().total).toBe(5);
    });

    test('SHOW_UNIVERSE=off disables lookups and refresh', async () => {
        process.env.SHOW_UNIVERSE = 'off';
        jest.resetModules();
        service = require('../../src/services/show-universe');
        await expect(service.refresh()).resolves.toBe(0);
        expect(service.getByImdb('tt0903747')).toBeNull();
    });
});

describe('snapshot', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');

    let snapshotPath;

    function mockSparql() {
        axios.get.mockImplementation(async (url, opts) => {
            const q = opts.params.query;
            if (q.includes('wdt:P4983 ?anchor')) return sparqlResponse(BB_TMDB_SET);
            if (q.includes('wdt:P4835 ?anchor')) return sparqlResponse(BB_TVDB_SET);
            return sparqlResponse(IMDB_SET);
        });
    }

    const SNAPSHOT_RECORDS = [
        { imdbId: 'tt0903747', tmdbId: 1396, tvdbId: 81189, title: 'Breaking Bad', year: 2008 },
        { imdbId: null, tmdbId: null, tvdbId: 999001, title: 'Tvdb Only Show', year: 1999 },
        { imdbId: 'tt0000010', tmdbId: null, tvdbId: null, title: 'Imdb Only Show', year: 1975 },
        { imdbId: 'tt0000011', tmdbId: 777001, tvdbId: null, title: 'Ambiguous One', year: null },
        { imdbId: 'tt0000012', tmdbId: 777001, tvdbId: null, title: 'Ambiguous Two', year: null }
    ];

    beforeEach(() => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'show-universe-'));
        snapshotPath = path.join(dir, 'snapshot.json');
        process.env.SHOW_UNIVERSE_SNAPSHOT_PATH = snapshotPath;
        jest.resetModules();
        axios = require('axios');
        service = require('../../src/services/show-universe');
    });

    afterEach(() => {
        delete process.env.SHOW_UNIVERSE_SNAPSHOT_PATH;
        delete process.env.SHOW_UNIVERSE_BOOT_RETRY_MS;
    });

    test('a successful refresh persists a snapshot a fresh process can load', async () => {
        mockSparql();
        await service.refresh();
        expect(fs.existsSync(snapshotPath)).toBe(true);

        jest.resetModules();
        const fresh = require('../../src/services/show-universe');
        expect(fresh.getStats().built).toBe(false);
        expect(fresh.loadSnapshot()).toBe(true);
        expect(fresh.getByTmdb(1396)).toMatchObject({ title: 'Breaking Bad', year: 2008 });
        expect(fresh.getByTvdb(999001).title).toBe('Tvdb Only Show');
        expect(fresh.getStats().total).toBe(5);
    });

    test('a loaded snapshot keeps the live build strictness', () => {
        fs.writeFileSync(snapshotPath, JSON.stringify({ builtAt: new Date().toISOString(), records: SNAPSHOT_RECORDS }));
        expect(service.loadSnapshot()).toBe(true);
        // TMDB 777001 is claimed by two records that disagree on IMDb.
        expect(service.getByTmdb(777001)).toBeNull();
        expect(service.getByImdb('tt0000011').title).toBe('Ambiguous One');
    });

    test('a snapshot below the floor is ignored', () => {
        fs.writeFileSync(snapshotPath, JSON.stringify({ builtAt: new Date().toISOString(), records: SNAPSHOT_RECORDS.slice(0, 2) }));
        expect(service.loadSnapshot()).toBe(false);
        expect(service.getStats().built).toBe(false);
        expect(service.getByImdb('tt0903747')).toBeNull();
    });

    test('a snapshot with an unparseable date still serves and reads as stale', async () => {
        fs.writeFileSync(snapshotPath, JSON.stringify({ builtAt: 'not a date', records: SNAPSHOT_RECORDS }));
        expect(service.loadSnapshot()).toBe(true);
        expect(service.getByImdb('tt0903747')).toMatchObject({ title: 'Breaking Bad' });
        expect(service.getStats().builtAt.getTime()).toBe(0);
    });

    test('SHOW_UNIVERSE=off loads no snapshot and writes none', async () => {
        fs.writeFileSync(snapshotPath, JSON.stringify({ builtAt: new Date().toISOString(), records: SNAPSHOT_RECORDS }));
        process.env.SHOW_UNIVERSE = 'off';
        jest.resetModules();
        service = require('../../src/services/show-universe');
        expect(service.loadSnapshot()).toBe(false);
        expect(service.getStats().built).toBe(false);
    });

    test('boot retry keeps building until a build lands', async () => {
        process.env.SHOW_UNIVERSE_BOOT_RETRY_MS = '5';
        jest.resetModules();
        axios = require('axios');
        service = require('../../src/services/show-universe');
        let attempts = 0;
        axios.get.mockImplementation(async (url, opts) => {
            attempts += 1;
            if (attempts <= 6) throw new Error('wikidata down');
            const q = opts.params.query;
            if (q.includes('wdt:P4983 ?anchor')) return sparqlResponse(BB_TMDB_SET);
            if (q.includes('wdt:P4835 ?anchor')) return sparqlResponse(BB_TVDB_SET);
            return sparqlResponse(IMDB_SET);
        });
        service.startRefresher();
        for (let i = 0; i < 100 && !service.getStats().built; i++) {
            await new Promise(r => setTimeout(r, 20));
        }
        expect(service.getStats().built).toBe(true);
        expect(service.getByImdb('tt0903747')).toMatchObject({ title: 'Breaking Bad' });
    });
});
