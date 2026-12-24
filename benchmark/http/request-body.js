'use strict';

const common = require('../common.js');
const path = require('path');

const bench = common.createBenchmark(main, {
  len: [64, 16384],
  c: [50],
  duration: 5,
});

function main({ len, c, duration }) {
  const http = require('http');
  const headers = {
    'Content-Type': 'text/plain',
    'Content-Length': '2',
  };

  const server = http.createServer((req, res) => {
    let received = 0;
    req.on('data', (chunk) => { received += chunk.length; });
    req.on('end', () => {
      res.writeHead(received === len ? 200 : 500, headers);
      res.end('ok');
    });
  });

  server.listen(0, () => {
    bench.http({
      connections: c,
      duration,
      port: server.address().port,
      script: path.resolve(__dirname, '../fixtures/post.lua'),
      scriptArgs: [len],
    }, () => {
      server.close();
    });
  });
}
