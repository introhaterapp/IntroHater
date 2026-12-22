// Standalone catalog dump import runner.
// Loads production env, connects to Mongo, and calls the importer's
// capped pass (20k episodes) repeatedly until the full pass completes
// (watermark set). Progress lives in the shared DB state key, so this
// is resumable and safe to re-run.
const fs = require('fs');
for (const line of fs.readFileSync(__dirname + '/.env.production', 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) process.env[m[1]] = m[2];
}

(async () => {
  const mongo = require('./src/services/mongodb');
  const db = await mongo.connect();
  if (!db) { console.error('MONGO CONNECT FAILED'); process.exit(1); }
  console.log('mongo connected:', db.databaseName);

  const indexer = require('./src/services/indexer');
  // The direct dump endpoint is 404ing (Dec 17); the same daily dump is
  // published as a GitHub release asset. Point the importer at it.
  require('./src/config/constants').DUMP_IMPORT.DUMP_URL =
    'https://github.com/SkipDB-TV/skipdb/releases/download/data-2026-12-17/skipdb-dump.json';
  for (let call = 1; call <= 8; call++) {
    const before = await indexer.getDumpImportState();
    console.log(`[call ${call}] before: episodeIndex=${before.episodeIndex} watermark=${before.watermark} importedTotal=${before.stats.totalSegmentsImported} processedTotal=${before.stats.totalEpisodesProcessed}`);
    await indexer.indexDumpCatalog();
    const after = await indexer.getDumpImportState();
    console.log(`[call ${call}] after: episodeIndex=${after.episodeIndex} watermark=${after.watermark} importedTotal=${after.stats.totalSegmentsImported} processedTotal=${after.stats.totalEpisodesProcessed} lastCycleSegments=${after.stats.lastCycleSegments}`);
    if (after.watermark && after.episodeIndex === 0 && after.stats.lastCycleSegments === 0) break;
  }
  const final = await indexer.getDumpImportState();
  console.log('FINAL', JSON.stringify(final.stats));
  process.exit(0);
})().catch(e => { console.error('RUNNER ERROR', e && e.message); process.exit(1); });
