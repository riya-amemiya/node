'use strict';

const { spawnSync } = require('child_process');
const { mkdtempSync, rmSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');

const root = join(__dirname, '..', '..', '..');
const npm = join(root, 'deps', 'npm');
const cache = mkdtempSync(join(tmpdir(), 'node-builtins-pgo-npm-'));

function run(...args) {
  const { status, stderr } = spawnSync(
    process.execPath,
    [join(npm, 'bin', 'npm-cli.js'), ...args, '--offline', '--cache', cache],
    { cwd: npm, maxBuffer: 256 * 1024 * 1024 },
  );
  if (status !== 0) {
    throw new Error(`npm ${args.join(' ')} failed\n${stderr}`);
  }
}

try {
  for (let i = 0; i < 5; i++) {
    run('query', '*');
    run('pack', '--dry-run', '--json', '--ignore-scripts');
  }
} finally {
  rmSync(cache, { recursive: true, force: true });
}
