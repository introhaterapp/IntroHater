// Standalone MediaLookup catalog sync v2 runner.
// v1 (indexer.indexMediaLookupCatalog) only ever walked shows already
// reachable from Cinemeta's popular catalogs + our own DB, and abandoned
// a show after 5 consecutive episode misses. This runner widens the
// show pool (Cinemeta catalogs paged deeper + every show in our catalog
// + shows our API users actually looked up), walks each show's full
// Cinemeta episode list with no miss cutoff, and guards MediaLookup's
// usage quota: it probes x-usagelimit-remaining and halts with a
// reserve left over, because the production addon shares this API key
// for live fallback reads. Resumable: progress lives in the
// indexer:theintrodb_v2_state cache key. Safe to re-run.
const fs = require('fs');
for (const line of fs.readFileSync(__dirname + '/.env.production', 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) process.env[m[1]] = m[2];
}

const axios = require('axios');

const STATE_KEY = 'indexer:theintrodb_v2_state';
const USAGE_FLOOR = 2000; // keep this much quota in reserve for production
const RATE_GATE_MS = 140;  // ~7 fetch starts/sec, well under 120/10s
const WORKERS = 4;

async function probeUsage(headers) {
  const key = process.env.MEDIA_LOOKUP_API_KEY;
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
  console.log('mongo connected:', db.databaseName);

  const skipService = require('./src/services/skip-service');
  const catalogService = require('./src/services/catalog');
  const cacheRepository = require('./src/repositories/cache.repository');

  // ---------- Build the show pool ----------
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
  console.log('cinemeta pool:', pool.size);

  try {
    const local = await db.collection('catalog').distinct('imdbId');
    for (const id of local) if (id && id.startsWith('tt')) pool.add(id);
  } catch (e) { console.log('local catalog merge failed:', e.message); }
  console.log('after local merge:', pool.size);

  try {
    const endpoints = await db.collection('apiUsage').distinct('endpoint');
    for (const ep of endpoints) {
      const m = String(ep).match(/(tt\d{7,8})/);
      if (m) pool.add(m[1]);
    }
  } catch (e) { console.log('apiUsage merge failed:', e.message); }
  console.log('final pool:', pool.size);

  // ---------- State ----------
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
  const shows = [...pool].filter(id => !done.has(id));
  console.log(`resuming: ${done.size} shows already done, ${shows.length} to go`);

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
          const result = await skipService.fetchMediaLookupDetailed(imdbId, sNum, epNum);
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

  console.log('FINAL', JSON.stringify({ ...state.stats, halted, usageRemaining: usage, poolSize: pool.size, doneShows: state.doneShows.length }));
  process.exit(0);
})().catch(e => { console.error('RUNNER ERROR', e && e.message); process.exit(1); });
