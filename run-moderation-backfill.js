// Moderation V2 backfill runner (one-time; safe to re-run).
//   node run-moderation-backfill.js                  -> dry run, writes nothing
//   node run-moderation-backfill.js --apply          -> persists holds,
//        upserts conflicts, re-bakes changed episodes
//   node run-moderation-backfill.js --out report.json -> also write
//        the JSON report to a file (progress logs go to stderr via
//        the app logger, so stdout stays parseable JSON).
const fs = require('fs');
const envPath = __dirname + '/.env.production';
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

(async () => {
  const mongo = require('./src/services/mongodb');
  const db = await mongo.connect();
  if (!db) { console.error('MONGO CONNECT FAILED'); process.exit(1); }

  const { runBackfill } = require('./src/services/moderation-backfill');
  const report = await runBackfill({ dryRun: !process.argv.includes('--apply') });
  const outIdx = process.argv.indexOf('--out');
  if (outIdx >= 0 && process.argv[outIdx + 1]) {
    fs.writeFileSync(process.argv[outIdx + 1], JSON.stringify(report, null, 2));
  }
  console.log(JSON.stringify(report, null, 2));
  await mongo.close();
  process.exit(0);
})().catch(e => { console.error('BACKFILL FAILED', e); process.exit(1); });
