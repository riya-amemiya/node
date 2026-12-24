'use strict';

const common = require('../common.js');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

if (isMainThread) {
  const bench = common.createBenchmark(main, {
    method: ['text', 'json', 'arrayBuffer', 'bytes'],
    len: [64, 65536, 1048576],
    n: [5e3],
  }, {
    test: { len: 64 },
    combinationFilter: ({ method, len }) => method !== 'bytes' || len === 65536,
  });

  function main({ method, len, n }) {
    const count = len > 65536 ? Math.ceil(n / 10) : n;
    const server = new Worker(__filename, { workerData: len });
    server.once('message', async (port) => {
      const url = `http://127.0.0.1:${port}/`;
      for (let i = 0; i < Math.min(count, 200); i++) {
        await (await fetch(url))[method]();
      }
      bench.start();
      for (let i = 0; i < count; i++) {
        await (await fetch(url))[method]();
      }
      bench.end(count);
      await server.terminate();
      process.exit(0);
    });
  }
} else {
  const http = require('http');
  const body = Buffer.from(JSON.stringify('a'.repeat(workerData - 2)));
  const server = http.createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Length': body.length,
    });
    res.end(body);
  });
  server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port));
}
