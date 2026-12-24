'use strict';

const { writeFileSync } = require('fs');
const { join } = require('path');
const { setFlagsFromString } = require('v8');
const { threadId } = require('worker_threads');

setFlagsFromString('--allow-natives-syntax');
const getCounters = new Function('return %GetAndResetTurboProfilingData()');

process.on('exit', () => {
  writeFileSync(
    join(process.env.NODE_V8_BUILTINS_PGO_DIR, `${process.pid}.${threadId}.log`),
    getCounters(),
  );
});
