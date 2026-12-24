'use strict';

const { spawnSync } = require('child_process');
const { join } = require('path');

const root = join(__dirname, '..', '..', '..');

function run(...args) {
  const { status, stderr } = spawnSync(process.execPath, args, { cwd: root });
  if (status !== 0) {
    throw new Error(`node ${args.join(' ')} failed\n${stderr}`);
  }
}

for (let i = 0; i < 10; i++) {
  run('-e', '0');
  run('--input-type=module', '-e', 'import "node:http"; import "node:stream/promises";');
  run(join('deps', 'npm', 'bin', 'npm-cli.js'), '--version');
}
