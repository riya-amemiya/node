'use strict';

const common = require('../common.js');
const path = require('path');

const bench = common.createBenchmark(main, {
  depth: [1, 16],
  len: [64],
  c: [50],
  duration: 5,
});

function main({ depth, len, c, duration }) {
  const http = require('http');
  const body = 'a'.repeat(len);
  const headers = {
    'Content-Type': 'text/plain',
    'Content-Length': `${len}`,
  };

  const server = http.createServer((req, res) => {
    res.writeHead(200, headers);
    res.end(body);
  });

  server.listen(0, () => {
    bench.http({
      connections: c,
      duration,
      port: server.address().port,
      script: path.resolve(__dirname, '../fixtures/pipeline.lua'),
      scriptArgs: [depth],
    }, () => {
      server.close();
    });
  });
}
