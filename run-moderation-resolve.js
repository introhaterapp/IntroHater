// Moderation V2 policy resolution runner: applies POLICY.md to the
// exceptions queue (conflicts + held segments) and prints the
// markdown decision log to stdout. Runs after the nightly job.
//   node run-moderation-resolve.js            live pass
//   node run-moderation-resolve.js --dry-run  decisions only, no writes
const fs = require('fs');
const envPath = __dirname + '/.env.production';
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

(async () => {
  const dryRun = process.argv.includes('--dry-run');
  const mongo = require('./src/services/mongodb');
  const db = await mongo.connect();
  if (!db) { console.error('MONGO CONNECT FAILED'); process.exit(1); }

  const { runResolve, formatLog } = require('./src/services/moderation-resolve');
  const result = await runResolve({ dryRun });
  console.log(formatLog(result));
  await mongo.close();
  process.exit(0);
})().catch(e => { console.error('RESOLVE FAILED', e); process.exit(1); });
