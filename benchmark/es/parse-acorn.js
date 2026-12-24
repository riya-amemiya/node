'use strict';

const common = require('../common.js');
const fs = require('fs');

const bench = common.createBenchmark(main, {
  n: [30],
});

function main({ n }) {
  const file = require.resolve('../../deps/acorn/acorn/dist/acorn.js');
  const { parse } = require(file);
  const source = fs.readFileSync(file, 'utf8');
  const options = { ecmaVersion: 'latest' };

  bench.start();
  for (let i = 0; i < n; i++) {
    parse(source, options);
  }
  bench.end(n);
}
