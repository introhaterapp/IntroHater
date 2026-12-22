// Shard-math verification for run-theintrodb-v3.js.
// Extracts shardOf() verbatim from the v3 source (no hand copy, so the
// test can never drift from the code it checks) and verifies:
//   1. determinism — same id always lands in the same shard
//   2. coverage + disjointness — every id lands in exactly one shard
//   3. balance — no shard is starved or overloaded over a realistic
//      IMDb id space (tt + 7 digits, the pool's shape)
//   4. state-key separation — v3 source keys state per shard index and
//      reads the v2 state doc read-only for the done list
// Run: node shard-math-test.js [path-to-v3]
const fs = require('fs');
const srcPath = process.argv[2] || '/home/hatch/workspace/ih-qa/run-theintrodb-v3.js';
const src = fs.readFileSync(srcPath, 'utf8');

const m = src.match(/function shardOf\(id\) \{[\s\S]*?\n\}/);
if (!m) { console.error('FAIL: shardOf() not found in v3 source'); process.exit(1); }

let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
};

for (const shardCount of [2, 3, 4]) {
  const SHARD_COUNT = shardCount;
  const shardOf = eval(`(${m[0].replace('function shardOf', 'function')})`);
  const counts = new Array(shardCount).fill(0);
  const seen = new Map();
  let collisions = 0;
  const N = 14710; // pool size at last v2 state check
  for (let i = 1; i <= N; i++) {
    const id = 'tt' + String(i).padStart(7, '0');
    const s = shardOf(id);
    if (!(s >= 0 && s < shardCount)) { collisions++; continue; }
    if (seen.has(id) && seen.get(id) !== s) collisions++;
    seen.set(id, s);
    counts[s]++;
    // determinism: second call must agree
    if (shardOf(id) !== s) collisions++;
  }
  const total = counts.reduce((a, b) => a + b, 0);
  const maxDev = Math.max(...counts.map(c => Math.abs(c - N / shardCount) / (N / shardCount)));
  check(`SHARD_COUNT=${shardCount} coverage`, total === N && seen.size === N, `${total}/${N} ids assigned`);
  check(`SHARD_COUNT=${shardCount} disjoint+deterministic`, collisions === 0, `${collisions} violations`);
  check(`SHARD_COUNT=${shardCount} balance`, maxDev < 0.05, `counts=${counts.join('/')} max deviation ${(maxDev * 100).toFixed(2)}%`);
}

check('state key is per-shard', src.includes('indexer:theintrodb_v3_state_${SHARD_INDEX}'));
check('v2 state read for done list', src.includes("V2_STATE_KEY = 'indexer:theintrodb_v2_state'") && src.includes('alreadyDone'));
check('env key wins over .env.production', src.includes('!(m[1] in process.env)'));
check('usage floor is per-key env', src.includes("process.env.USAGE_FLOOR || '2000'"));

console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
