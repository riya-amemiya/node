'use strict';

const common = require('../common.js');
const assert = require('assert');

const bench = common.createBenchmark(main, {
  method: ['build', 'walk'],
  depth: [18],
  n: [20],
});

function build(depth) {
  if (depth === 0) {
    return { left: null, right: null };
  }
  return { left: build(depth - 1), right: build(depth - 1) };
}

function count(node) {
  return node.left === null ? 1 : 1 + count(node.left) + count(node.right);
}

function main({ method, depth, n }) {
  const nodes = 2 ** (depth + 1) - 1;
  let root = build(depth);

  switch (method) {
    case 'build':
      bench.start();
      for (let i = 0; i < n; i++) {
        root = build(depth);
      }
      bench.end(n);
      assert.strictEqual(count(root), nodes);
      break;
    case 'walk': {
      let total = 0;
      bench.start();
      for (let i = 0; i < n; i++) {
        total += count(root);
      }
      bench.end(n);
      assert.strictEqual(total, nodes * n);
      break;
    }
    default:
      throw new Error(`Unexpected method "${method}"`);
  }
}
