'use strict';
const common = require('../common');
const assert = require('assert');
const http = require('http');
const net = require('net');

const cases = [
  {
    respond: (res) => res.end('hello'),
    direct: true,
    head: 'Content-Length: 5',
    body: Buffer.from('hello'),
  },
  {
    respond: (res) => res.end('caf\u00e9 \u3042'),
    direct: true,
    head: 'Content-Length: 9',
    body: Buffer.from('caf\u00e9 \u3042'),
  },
  {
    respond: (res) => res.end('caf\u00e9', 'latin1'),
    direct: true,
    head: 'Content-Length: 4',
    body: Buffer.from('caf\u00e9', 'latin1'),
  },
  {
    respond: (res) => res.end(Buffer.from([0, 255, 128])),
    direct: true,
    head: 'Content-Length: 3',
    body: Buffer.from([0, 255, 128]),
  },
  {
    respond: (res) => res.end(new Uint8Array([1, 2, 3, 4]).subarray(1, 3)),
    direct: true,
    head: 'Content-Length: 2',
    body: Buffer.from([2, 3]),
  },
  {
    respond: (res) => res.end(),
    direct: true,
    head: 'Content-Length: 0',
    body: Buffer.alloc(0),
  },
  {
    respond: (res) => {
      res.writeHead(201, { 'Content-Length': 2 });
      res.end('ok');
    },
    direct: true,
    status: '201 Created',
    head: 'Content-Length: 2',
    body: Buffer.from('ok'),
  },
  {
    respond: (res) => {
      res.setHeader('X-Name', 'caf\u00e9');
      res.end(Buffer.from('ok'));
    },
    direct: true,
    head: Buffer.from('X-Name: caf\u00e9\r\nContent-Length: 2', 'latin1'),
    body: Buffer.from('ok'),
  },
  {
    respond: (res) => res.end('x'.repeat(16 * 1024)),
    direct: true,
    head: 'Content-Length: 16384',
    body: Buffer.alloc(16 * 1024, 'x'),
  },
  {
    respond: (res) => res.end('x'.repeat(16 * 1024 + 1)),
    direct: false,
    head: 'Content-Length: 16385',
    body: Buffer.alloc(16 * 1024 + 1, 'x'),
  },
  {
    respond: (res) => res.end('aGk=', 'base64'),
    direct: false,
    head: 'Content-Length: 2',
    body: Buffer.from('hi'),
  },
  {
    respond: (res) => {
      res.socket.cork();
      res.end('corked');
    },
    direct: false,
    head: 'Content-Length: 6',
    body: Buffer.from('corked'),
  },
  {
    respond: common.mustCall((res) => {
      const { _writeGeneric } = res.socket;
      res.socket._writeGeneric = common.mustCall(function(...args) {
        delete this._writeGeneric;
        return Reflect.apply(_writeGeneric, this, args);
      });
      res.end('patched');
    }),
    direct: false,
    head: 'Content-Length: 7',
    body: Buffer.from('patched'),
  },
];

for (const { respond, direct, status = '200 OK', head, body } of cases) {
  let calls = 0;
  const server = http.createServer(common.mustCall((req, res) => {
    const handle = req.socket._handle;
    const { writeHeadAndBody } = handle;
    handle.writeHeadAndBody = function(...args) {
      calls++;
      return Reflect.apply(writeHeadAndBody, this, args);
    };
    res.sendDate = false;
    res.removeHeader('connection');
    res.on('finish', common.mustCall(() => {
      assert.strictEqual(res.writableFinished, true);
      assert.strictEqual(res.writableLength, 0);
    }));
    respond(res);
    assert.strictEqual(res.headersSent, true);
    assert.strictEqual(res.writableEnded, true);
    assert.strictEqual(res.writableFinished, false);
  }));
  server.listen(0, common.mustCall(() => {
    const client = net.connect(server.address().port);
    const received = [];
    client.on('data', (chunk) => received.push(chunk));
    client.on('end', common.mustCall(() => {
      assert.deepStrictEqual(
        Buffer.concat(received),
        Buffer.concat([
          Buffer.from(`HTTP/1.1 ${status}\r\n`),
          Buffer.from(head),
          Buffer.from('\r\n\r\n'),
          body,
        ]));
      assert.strictEqual(calls, direct ? 1 : 0);
      server.close();
    }));
    client.write('GET / HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n');
  }));
}
