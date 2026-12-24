'use strict';
const common = require('../common');
const assert = require('assert');
const http = require('http');
const net = require('net');
const { getSystemErrorMap } = require('util');

const body = 'x'.repeat(16 * 1024);

{
  let responses = 0;
  let pending = false;
  const received = [];

  const server = http.createServer(common.mustCallAtLeast((req, res) => {
    const handle = req.socket._handle;
    if (responses++ === 0) {
      const { writeHeadAndBody } = handle;
      handle.writeHeadAndBody = function(...args) {
        const result = Reflect.apply(writeHeadAndBody, this, args);
        pending = typeof result === 'object';
        return result;
      };
    }
    res.on('finish', common.mustCall(() => {
      if (pending) {
        assert.strictEqual(client.isPaused(), false);
        client.end();
      } else {
        client.write('GET / HTTP/1.1\r\nHost: a\r\n\r\n');
      }
    }));
    res.end(body);
    if (pending) {
      assert.notStrictEqual(req.socket.writableLength, 0);
      assert.strictEqual(res.writableFinished, false);
      setImmediate(common.mustCall(() => {
        assert.strictEqual(res.writableFinished, false);
        client.resume();
      }));
    }
  }));

  let client;
  server.listen(0, common.mustCall(() => {
    client = net.connect(server.address().port);
    client.on('data', (chunk) => received.push(chunk));
    client.pause();
    client.on('end', common.mustCall(() => {
      const parts = Buffer.concat(received).toString('latin1').split(body);
      assert.strictEqual(parts.length, responses + 1);
      assert.strictEqual(parts.pop(), '');
      for (const part of parts)
        assert.match(part, /^HTTP\/1\.1 200 OK\r\n[^]*\r\n\r\n$/);
      server.close();
    }));
    client.write('GET / HTTP/1.1\r\nHost: a\r\n\r\n');
  }));
}

{
  const [UV_EPIPE] = [...getSystemErrorMap()].find(([, [name]]) => name === 'EPIPE');
  const server = http.createServer(common.mustCall((req, res) => {
    req.socket._handle.writeHeadAndBody = common.mustCall(() => UV_EPIPE);
    req.socket.on('error', common.mustCall((err) => {
      assert.strictEqual(err.code, 'EPIPE');
      assert.strictEqual(err.syscall, 'write');
    }));
    res.on('close', common.mustCall(() => server.close()));
    res.end(body);
  }));
  server.listen(0, common.mustCall(() => {
    const client = net.connect(server.address().port);
    client.on('data', common.mustNotCall());
    client.on('close', common.mustCall());
    client.write('GET / HTTP/1.1\r\nHost: a\r\n\r\n');
  }));
}
