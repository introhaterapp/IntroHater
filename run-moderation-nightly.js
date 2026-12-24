// Moderation V2 nightly runner: behavior demotions (report-only for
// the first runs, per spec), source reputation, conflict
// resurfacing. Prints the JSON report to stdout; the report is also
// stored in the moderationNightlyReports collection.
//   node run-moderation-nightly.js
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

  const { runNightly } = require('./src/services/moderation-v2');
  const report = await runNightly();
  console.log(JSON.stringify(report, (k, v) => (v instanceof Date ? v.toISOString() : v), 2));
  await mongo.close();
  process.exit(0);
})().catch(e => { console.error('NIGHTLY FAILED', e); process.exit(1); });
