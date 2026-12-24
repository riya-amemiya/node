'use strict';

const common = require('../common');
if (!process.config.variables.v8_enable_sparkplug_plus) {
  common.skip('missing Sparkplug+');
}

const assert = require('assert');
const { spawnSync } = require('child_process');

const { status, stdout } = spawnSync(process.execPath, ['--v8-options'], { encoding: 'utf8' });
assert.match(stdout, /^ +--sparkplug-plus .*\n +type: bool +default: --sparkplug-plus$/m);
assert.strictEqual(status, 0);
