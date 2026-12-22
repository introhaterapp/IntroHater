// TheIntroDB hydration v3 — sharded, multi-key parallel runner.
// One process per API key. Each process owns a disjoint shard of the
// remaining show pool (stable hash of the IMDb id), keeps its own
// state doc, and burns only its own key's daily budget, so N keys in
// parallel finish the pool roughly N times sooner than the v2 single
// sequential runner. Ordering inside a shard: shows our own API users
// actually look up go first, so useful coverage lands early.
//
// Env:
//   THEINTRODB_API_KEY  this shard's key (wins over .env.production)
//   SHARD_INDEX         0-based shard number
//   SHARD_COUNT         total shards
//   USAGE_FLOOR         reserve to leave on this key (default 2000;
//                       harvest-only keys can go lower)
//   RATE_GATE_MS        min ms between fetch starts (default 120)
// State: indexer:theintrodb_v3_state_<SHARD_INDEX>; the v2 state doc
// is read once at start so already-walked shows are never repeated.
const fs = require('fs');
for (const line of fs.readFileSync(__dirname + '/.env.production', 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
}

const axios = require('axios');

const SHARD_INDEX = parseInt(process.env.SHARD_INDEX || '0', 10);
const SHARD_COUNT = parseInt(process.env.SHARD_COUNT || '1', 10);
const STATE_KEY = `indexer:theintrodb_v3_state_${SHARD_INDEX}`;
const V2_STATE_KEY = 'indexer:theintrodb_v2_state';
const USAGE_FLOOR = parseInt(process.env.USAGE_FLOOR || '2000', 10);
const RATE_GATE_MS = parseInt(process.env.RATE_GATE_MS || '120', 10);
const WORKERS = 4;

function shardOf(id) {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % SHARD_COUNT;
}

async function probeUsage() {
  const key = process.env.THEINTRODB_API_KEY;
  const res = await axios.get('https://api.theintrodb.org/v4/media?imdb_id=tt0903747&season=1&episode=1', {
    headers: key ? { Authorization: `Bearer ${key}` } : {},
    timeout: 10000,
    validateStatus: () => true
  });
  const rem = parseInt(res.headers['x-usagelimit-remaining'], 10);
  return Number.isFinite(rem) ? rem : null;
}

(async () => {
  const mongo = require('./src/services/mongodb');
  const db = await mongo.connect();
  if (!db) { console.error('MONGO CONNECT FAILED'); process.exit(1); }
  console.log(`shard ${SHARD_INDEX}/${SHARD_COUNT} | mongo connected:`, db.databaseName);

  const skipService = require('./src/services/skip-service');
  const catalogService = require('./src/services/catalog');
  const cacheRepository = require('./src/repositories/cache.repository');

  // ---------- Build the show pool (same sources as v2) ----------
  const pool = new Set();
  const catalogs = [
    'top', 'year', 'imdbRating',
    'top/genre=Drama', 'top/genre=Comedy', 'top/genre=Action',
    'top/genre=Thriller', 'top/genre=Sci-Fi', 'top/genre=Crime',
    'top/genre=Horror', 'top/genre=Animation', 'top/genre=Fantasy',
    'top/genre=Mystery', 'top/genre=Romance', 'top/genre=Documentary',
    'top/genre=Adventure', 'top/genre=Family', 'top/genre=War',
    'top/genre=History', 'top/genre=Music', 'top/genre=Western',
    'top/genre=Reality', 'top/genre=Talk-Show', 'top/genre=News'
  ];
  for (const cat of catalogs) {
    for (let skip = 0; skip < 1000; skip += 100) {
      try {
        const url = `https://v3-cinemeta.strem.io/catalog/series/${cat}/skip=${skip}.json`;
        const res = await axios.get(url, { timeout: 10000 });
        const metas = res.data?.metas || [];
        if (metas.length === 0) break;
        for (const meta of metas) {
          if (meta.id && meta.id.startsWith('tt')) pool.add(meta.id);
        }
      } catch { break; }
    }
  }
  try {
    const local = await db.collection('catalog').distinct('imdbId');
    for (const id of local) if (id && id.startsWith('tt')) pool.add(id);
  } catch (e) { console.log('local catalog merge failed:', e.message); }

  // Demand map: how often our own API users looked each show up.
  const demand = new Map();
  try {
    const rows = await db.collection('apiUsage').aggregate([
      { $group: { _id: '$endpoint', n: { $sum: 1 } } }
    ]).toArray();
    for (const row of rows) {
      const m = String(row._id).match(/(tt\d{7,8})/);
      if (m) {
        demand.set(m[1], (demand.get(m[1]) || 0) + row.n);
        pool.add(m[1]);
      }
    }
  } catch (e) { console.log('apiUsage merge failed:', e.message); }
  console.log('final pool:', pool.size);

  // ---------- State ----------
  const v2State = await cacheRepository.getCache(V2_STATE_KEY).catch(() => null);
  const alreadyDone = new Set((v2State && v2State.doneShows) || []);
  let state = await cacheRepository.getCache(STATE_KEY) || {
    doneShows: [], stats: null, startedAt: new Date().toISOString()
  };
  if (!state.stats) {
    state.stats = {
      totalSegmentsImported: 0, totalEpisodesChecked: 0, totalLookups: 0,
      showsWithData: 0, showsProcessed: 0, skippedNullEnd: 0, mismatches: 0,
      startedAt: new Date().toISOString()
    };
  }
  const done = new Set(state.doneShows);
  const shows = [...pool]
    .filter(id => !alreadyDone.has(id) && !done.has(id))
    .filter(id => shardOf(id) === SHARD_INDEX)
    .sort((a, b) => (demand.get(b) || 0) - (demand.get(a) || 0) || (a < b ? -1 : 1));
  console.log(`resuming: v2 did ${alreadyDone.size}, this shard did ${done.size}, ${shows.length} to go in shard`);

  let usage = await probeUsage().catch(() => null);
  console.log('usage remaining at start:', usage);
  if (usage !== null && usage < USAGE_FLOOR) {
    console.log('usage below floor, not starting');
    process.exit(0);
  }

  // ---------- Walk ----------
  let rateGateNext = 0;
  const waitForRateSlot = async () => {
    const now = Date.now();
    const slot = Math.max(now, rateGateNext);
    rateGateNext = slot + RATE_GATE_MS;
    const wait = slot - now;
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
  };

  let halted = false;
  let sinceProbe = 0;
  // Provider-dry circuit breaker (added Dec 21, Loop 5; retuned the
  // same day): the fetcher returns an empty result on provider
  // errors (500/429) just like a genuine miss, so a total TheIntroDB
  // outage would otherwise burn the pool — shows marked done with
  // nothing fetched. But the pool tail is legitimately near-empty,
  // and the first tuning (1,000 lookups) false-halted both shards
  // there. Halt only when a wide window — 5,000 lookups spanning at
  // least 100 shows — passes with ZERO imports (the in-flight show
  // is not marked done).
  let dryProbeLookups = 0;
  let dryProbeImported = 0;
  let dryProbeShows = 0;

  async function processShow(imdbId) {
    let showMeta = null;
    try {
      const metaRes = await axios.get(`https://v3-cinemeta.strem.io/meta/series/${imdbId}.json`, { timeout: 10000 });
      showMeta = metaRes.data?.meta;
    } catch { /* fall through to the grid */ }

    let episodes = [];
    if (showMeta && Array.isArray(showMeta.videos) && showMeta.videos.length > 0) {
      for (const v of showMeta.videos) {
        if (v.season && v.episode) episodes.push({ s: v.season, e: v.episode });
      }
    } else {
      for (let s = 1; s <= 5; s++) for (let e = 1; e <= 20; e++) episodes.push({ s, e });
    }

    let foundForShow = 0;
    let idx = 0;
    const worker = async () => {
      while (idx < episodes.length) {
        if (halted) return;
        const ep = episodes[idx++];
        const sNum = parseInt(ep.s, 10) || 1;
        const epNum = parseInt(ep.e, 10) || 0;
        const fullId = `${imdbId}:${sNum}:${epNum}`;
        try {
          const existing = await skipService.getSegments(fullId);
          state.stats.totalEpisodesChecked++;
          if (existing && existing.some(s => s.source === 'theintrodb')) continue;

          await waitForRateSlot();
          state.stats.totalLookups++;
          sinceProbe++;
          const result = await skipService.fetchTheIntroDBDetailed(imdbId, sNum, epNum);
          state.stats.skippedNullEnd += result.skippedNullEnd || 0;
          if (result.mismatch) state.stats.mismatches++;
          if (result.segments && result.segments.length > 0) {
            for (const seg of result.segments) {
              const saved = await skipService.addSkipSegment(fullId, seg.start, seg.end, seg.label, 'theintrodb', false);
              if (saved) { foundForShow++; state.stats.totalSegmentsImported++; }
            }
          }
          if (sinceProbe >= 1000) {
            sinceProbe = 0;
            usage = await probeUsage().catch(() => usage);
            console.log(`usage remaining: ${usage} | imported so far: ${state.stats.totalSegmentsImported} | lookups: ${state.stats.totalLookups}`);
            if (usage !== null && usage < USAGE_FLOOR) {
              console.log('USAGE FLOOR REACHED - halting with reserve intact');
              halted = true;
            }
            // Dry-window anchors only reset when imports advance;
            // otherwise the window keeps growing across probes.
            if (state.stats.totalSegmentsImported > dryProbeImported) {
              dryProbeLookups = state.stats.totalLookups;
              dryProbeImported = state.stats.totalSegmentsImported;
              dryProbeShows = state.stats.showsProcessed;
            } else if (state.stats.totalLookups - dryProbeLookups >= 5000
              && state.stats.showsProcessed - dryProbeShows >= 100) {
              console.log('PROVIDER DRY - no imports across 5000 lookups / 100+ shows, halting without marking further shows done');
              halted = true;
            }
          }
        } catch (epErr) {
          console.error('episode failed', fullId, epErr.message);
        }
      }
    };
    await Promise.all(Array.from({ length: WORKERS }, () => worker()));

    if (foundForShow > 0) {
      state.stats.showsWithData++;
      try { await catalogService.registerShow(imdbId); } catch { /* non-fatal */ }
    }
    state.stats.showsProcessed++;
    if (!halted) {
      state.doneShows.push(imdbId);
      done.add(imdbId);
    }
    await cacheRepository.setCache(STATE_KEY, state);
    if (state.stats.showsProcessed % 25 === 0) {
      console.log(`progress: ${state.stats.showsProcessed} shows, ${state.stats.totalSegmentsImported} segments imported, ${state.stats.totalEpisodesChecked} episodes checked`);
    }
  }

  for (const imdbId of shows) {
    if (halted) break;
    await processShow(imdbId);
  }

  console.log('FINAL', JSON.stringify({ ...state.stats, halted, usageRemaining: usage, poolSize: pool.size, doneShows: state.doneShows.length, shard: SHARD_INDEX }));
  process.exit(0);
})().catch(e => { console.error('RUNNER ERROR', e && e.message); process.exit(1); });
