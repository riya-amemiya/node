'use strict';

const common = require('../common.js');

const bench = common.createBenchmark(main, {
  op: ['property', 'arithmetic', 'compare'],
  group: [50],
  calls: [350],
  n: [5000],
});

const statements = {
  property: 'r += o.a.v; r += o.b.v; r += o.c.v; r += o.d.v;',
  arithmetic: 'r = r + x; r = r * 3; r = r - x; r = r % 1021;',
  compare: 'if (r < x) r++; if (x > r) r++; if (r === x) r--; if (r >= x) r--;',
};

function main({ op, group, calls, n }) {
  const body = statements[op].repeat(5);
  const functions = [];
  for (let i = 0; i < n; i++) {
    functions.push(new Function('o', 'x', `let r = ${i}; ${body} return r;`));
  }
  const object = { a: { v: 1 }, b: { v: 2 }, c: { v: 3 }, d: { v: 4 } };

  bench.start();
  for (let first = 0; first < n; first += group) {
    const last = Math.min(first + group, n);
    for (let call = 0; call < calls; call++) {
      for (let i = first; i < last; i++) {
        functions[i](object, call);
      }
    }
  }
  bench.end(n * calls);
}
