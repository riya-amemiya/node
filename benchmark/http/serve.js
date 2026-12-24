'use strict';

const common = require('../common.js');
const http = require('http');
const path = require('path');

const bench = common.createBenchmark(main, {
  type: ['static', 'text', 'json', 'echo'],
  depth: [1, 16],
  len: [64],
  c: [50],
  duration: 5,
});

function createServer(type, body) {
  const length = `${Buffer.byteLength(body)}`;
  switch (type) {
    case 'static':
    case 'text':
      return http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': length });
        res.end(body);
      }).listen(0);
    case 'json':
      return http.createServer((req, res) => {
        const json = JSON.stringify({ url: req.url, agent: req.headers.host, body });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(json),
        });
        res.end(json);
      }).listen(0);
    case 'echo':
      return http.createServer((req, res) => {
        let text = '';
        req.setEncoding('utf8');
        req.on('data', (chunk) => text += chunk);
        req.on('end', () => {
          res.writeHead(200, {
            'Content-Type': 'text/plain',
            'Content-Length': Buffer.byteLength(text),
          });
          res.end(text);
        });
      }).listen(0);
  }
}

function serve(type, body) {
  const headers = { 'Content-Type': 'text/plain' };
  switch (type) {
    case 'static':
      return http.serve({ port: 0, routes: { '/': { headers, body } } });
    case 'text':
      return http.serve({ port: 0 }, () => ({ headers, body }));
    case 'json':
      return http.serve({ port: 0 }, (request) => ({
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: request.url, agent: request.headers.host, body }),
      }));
    case 'echo':
      return http.serve({ port: 0 }, async (request) => ({
        headers,
        body: await request.text(),
      }));
  }
}

function main({ type, depth, len, c, duration }) {
  const start = typeof http.serve === 'function' ? serve : createServer;
  const server = start(type, 'a'.repeat(len));
  server.on('listening', () => {
    bench.http({
      connections: c,
      duration,
      port: server.address().port,
      script: path.resolve(__dirname, '../fixtures/serve.lua'),
      scriptArgs: [depth, type === 'echo' ? len : 0],
    }, () => {
      server.close();
    });
  });
}
