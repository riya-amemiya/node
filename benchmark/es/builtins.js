'use strict';

const common = require('../common.js');

const values = Array.from({ length: 1000 }, (_, i) => (i * 7919) % 1009);
const words = values.map((value) => `word${value}`);
const text = words.join(' ');
const records = values.map((value, id) => ({ id, value, name: words[id] }));

const methods = {
  'array-find-index': () => words.findIndex((word) => word === 'missing'),
  'array-includes': () => words.includes('missing'),
  'array-sort': () => values.toSorted((a, b) => a - b),
  'array-splice': () => {
    const array = values.slice();
    array.splice(10, 100, ...values.slice(0, 50));
    return array;
  },
  'map-iterate': () => {
    let sum = 0;
    for (const [key, value] of new Map(records.map(({ name, value }) => [name, value]))) {
      sum += key.length + value;
    }
    return sum;
  },
  'object-assign': () => records.map((record) => Object.assign({}, record, { value: 0 })),
  'promise-all': () => Promise.all(values.map(async (value) => value)),
  'regexp-match-all': () => [...text.matchAll(/word(\d+)/g)],
  'regexp-replace': () => text.replace(/\d+/g, (match) => match.length),
  'set-union': () => new Set(values).union(new Set(words)),
  'string-split': () => text.split(' '),
};

const bench = common.createBenchmark(main, {
  method: Object.keys(methods),
  n: [2e3],
}, {
  test: { n: 1 },
});

async function main({ n, method }) {
  const fn = methods[method];
  let result;
  for (let i = 0; i < 200; i++) {
    result = await fn();
  }
  bench.start();
  for (let i = 0; i < n; i++) {
    result = await fn();
  }
  bench.end(n);
  if (result === undefined) {
    throw new Error('Unexpected result');
  }
}
