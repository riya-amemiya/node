'use strict';

// This tests that the compile cache is enabled by default in a directory that
// only the current user can write to.

const common = require('../common');

if (common.isWindows) {
  common.skip('the ownership of the directory is not checked on Windows');
}

const { spawnSyncAndAssert } = require('../common/compile-cache');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const tmpdir = require('../common/tmpdir');

tmpdir.refresh();
const script = tmpdir.resolve('print-dir.js');
fs.writeFileSync(script, 'console.log(require("module").getCompileCacheDir());');
const enableScript = tmpdir.resolve('enable.js');
fs.writeFileSync(enableScript, `
const { constants, enableCompileCache, getCompileCacheDir } = require('module');
const { status } = enableCompileCache(process.env.TEST_DIR);
console.log(status === constants.compileCacheStatus.ENABLED, getCompileCacheDir());
require('./print-dir.js');
`);

let homes = 0;
function createHome() {
  const home = tmpdir.resolve(`home-${homes++}`);
  fs.mkdirSync(home, { mode: 0o755 });
  return home;
}

function getDefaultDir(home) {
  return path.join(home, common.isMacOS ? 'Library/Caches' : '.cache', 'node', 'compile-cache');
}

function run(args, env, stdout) {
  spawnSyncAndAssert(process.execPath, args, {
    env: {
      ...process.env,
      NODE_COMPILE_CACHE: undefined,
      NODE_DISABLE_COMPILE_CACHE: undefined,
      NODE_DEBUG_NATIVE: 'COMPILE_CACHE',
      XDG_CACHE_HOME: undefined,
      ...env,
    },
  }, { stdout, trim: true });
}

function isInside(dir) {
  return (output) => output.startsWith(dir + path.sep);
}

{
  const HOME = createHome();
  const dir = getDefaultDir(HOME);
  run([script], { HOME }, isInside(dir));
  assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700);
  const [tag] = fs.readdirSync(dir);
  assert.notStrictEqual(fs.readdirSync(path.join(dir, tag)).length, 0);
}

{
  const HOME = createHome();
  const XDG_CACHE_HOME = createHome();
  run([script], { HOME, XDG_CACHE_HOME }, isInside(path.join(XDG_CACHE_HOME, 'node', 'compile-cache')));
  assert.deepStrictEqual(fs.readdirSync(HOME), []);
  run([script], { HOME, XDG_CACHE_HOME: 'relative' }, isInside(getDefaultDir(HOME)));
}

for (const { args = [], env } of [
  { env: { NODE_DISABLE_COMPILE_CACHE: '1' } },
  { args: ['--permission', '--allow-fs-read=*', '--allow-fs-write=*'] },
  ...(process.features.inspector ? [{ args: ['--inspect=0'] }] : []),
]) {
  const HOME = createHome();
  run([...args, script], { HOME, ...env }, 'undefined');
  assert.deepStrictEqual(fs.readdirSync(HOME), []);
}

{
  const HOME = createHome();
  const NODE_COMPILE_CACHE = tmpdir.resolve('explicit');
  run([script], { HOME, NODE_COMPILE_CACHE }, isInside(NODE_COMPILE_CACHE));
  assert.deepStrictEqual(fs.readdirSync(HOME), []);
}

for (const target of [(home) => home, getDefaultDir]) {
  const HOME = createHome();
  const dir = target(HOME);
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0o777);
  run([script], { HOME }, 'undefined');
}

{
  const HOME = createHome();
  const TEST_DIR = tmpdir.resolve('api');
  run([enableScript], { HOME, TEST_DIR }, (output) => {
    const [first, second] = output.split('\n');
    return first.startsWith(`true ${TEST_DIR}${path.sep}`) && first === `true ${second}`;
  });
  const [tag] = fs.readdirSync(TEST_DIR);
  const extensions = fs.readdirSync(path.join(TEST_DIR, tag)).map((name) => path.extname(name));
  assert.deepStrictEqual(extensions.sort(), ['', '.resolution']);
}
