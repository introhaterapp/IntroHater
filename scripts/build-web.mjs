// Web build wrapper.
//
// The player's conversion engine source is not part of the
// public tree. When a private implementation is present at
// web/src/player/lib/player/private/convert.impl.ts (deploy
// trees carry it), it is swapped in for the duration of the
// build so the bundled player includes the real engine; the
// public stub at web/src/player/lib/player/convert.ts is
// restored afterwards, whatever the build outcome. Without the
// private file the build uses the stub as-is and the player's
// conversion rung simply reports itself unavailable.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, 'web', 'src', 'player', 'lib', 'player', 'convert.ts');
const impl = path.join(
  root,
  'web',
  'src',
  'player',
  'lib',
  'player',
  'private',
  'convert.impl.ts',
);

let stubBackup = null;
if (fs.existsSync(impl)) {
  stubBackup = fs.readFileSync(target, 'utf8');
  fs.copyFileSync(impl, target);
}

let status = 1;
try {
  const res = spawnSync('npx', ['astro', 'build', '--root', 'web'], {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  status = res.status ?? 1;
} finally {
  if (stubBackup !== null) fs.writeFileSync(target, stubBackup);
}
process.exit(status);
