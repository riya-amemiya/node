'use strict';

const common = require('./');
const childProcess = require('./child_process');
const fs = require('fs');
const tmpdir = require('./tmpdir');

// The compile cache is disabled while V8 coverage is being collected. In that
// case, check that the first child says so and skip the rest of the test.
function withCompileCache(spawn) {
  return (...args) => {
    if (!process.env.NODE_V8_COVERAGE) {
      return spawn(...args);
    }
    args.pop();
    childProcess.spawnSyncAndExit(...args, {
      stderr: /Disabled because V8 coverage is being collected/,
    });
    common.skip('the compile cache is disabled by V8 coverage');
  };
}

/**
 * Creates a home directory in the temporary directory of the test.
 * @returns {object} The environment variables that make a child process enable
 *   the compile cache by default in that directory.
 */
function createHomeForDefaultCache() {
  const home = tmpdir.resolve('home');
  fs.mkdirSync(home, { mode: 0o700 });
  return { HOME: home, LOCALAPPDATA: home, XDG_CACHE_HOME: undefined };
}

module.exports = {
  createHomeForDefaultCache,
  spawnSyncAndAssert: withCompileCache(childProcess.spawnSyncAndAssert),
  spawnSyncAndExit: withCompileCache(childProcess.spawnSyncAndExit),
};
