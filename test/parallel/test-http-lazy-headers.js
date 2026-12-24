// Flags: --expose-internals
'use strict';

const common = require('../common');
const assert = require('assert');
const http = require('http');
const net = require('net');
const { once } = require('events');
const { test } = require('node:test');
const { internalBinding } = require('internal/test/binding');
const { HTTPParser, knownHeaders } = internalBinding('http_parser');

async function receive(head, onRequest, options = {}) {
  const server = http.createServer(options, (req, res) => {
    onRequest(req);
    res.end();
  });
  server.listen(0);
  await once(server, 'listening');
  const socket = net.connect(server.address().port);
  socket.end(Buffer.from(head, 'latin1'));
  socket.resume();
  await once(socket, 'close');
  server.close();
  await once(server, 'close');
}

function request(...lines) {
  return ['GET / HTTP/1.1', ...lines, 'Connection: close', '', ''].join('\r\n');
}

test('every known header keeps its canonical and lowercase spelling', async () => {
  const names = knownHeaders.filter((name) => !/^(Connection|Content-Length|Transfer-Encoding|Expect|Upgrade)$/.test(name));
  assert.ok(names.includes('Host'));
  for (const spell of [(name) => name, (name) => name.toLowerCase(), (name) => name.toUpperCase()]) {
    for (let i = 0; i < names.length; i += 20) {
      const chunk = names.slice(i, i + 20).filter((name) => name !== 'Host');
      const lines = ['Host', ...chunk].map((name, index) => [spell(name), `v${index}`]);
      await receive(request(...lines.map((line) => line.join(': '))), common.mustCall((req) => {
        for (const [name, value] of lines) {
          const lower = name.toLowerCase();
          assert.deepStrictEqual(req.headers[lower], lower === 'set-cookie' ? [value] : value);
        }
        assert.deepStrictEqual(req.rawHeaders, [...lines.flat(), 'Connection', 'close']);
      }));
    }
  }
});

test('unknown names and unusual values', async () => {
  await receive(request('HOST: a', 'x-CuStOm: 1 \t ', 'X-Empty:', 'X-Latin1: \xe9\xff'), common.mustCall((req) => {
    assert.deepStrictEqual(req.headers, {
      '__proto__': null,
      'host': 'a',
      'x-custom': '1',
      'x-empty': '',
      'x-latin1': '\xe9\xff',
      'connection': 'close',
    });
    assert.deepStrictEqual(req.rawHeaders, [
      'HOST', 'a', 'x-CuStOm', '1', 'X-Empty', '', 'X-Latin1', '\xe9\xff', 'Connection', 'close',
    ]);
    assert.strictEqual(req.rawHeaders, req.rawHeaders);
    assert.strictEqual(req.headers, req.headers);
  }));
});

test('duplicates are merged like before', async () => {
  const head = request('Host: a', 'Host: b', 'Cookie: a=1', 'cookie: b=2', 'Accept: x', 'accept: y',
                       'Set-Cookie: c', 'set-cookie: d', 'X-A: 1', 'x-a: 2');
  const expected = {
    '__proto__': null,
    'host': 'a',
    'cookie': 'a=1; b=2',
    'accept': 'x, y',
    'set-cookie': ['c', 'd'],
    'x-a': '1, 2',
    'connection': 'close',
  };
  await receive(head, common.mustCall((req) => {
    assert.deepStrictEqual(req.headers, expected);
    assert.deepStrictEqual(req.headersDistinct.host, ['a', 'b']);
  }));
  await receive(head, common.mustCall((req) => {
    assert.deepStrictEqual(req.headers, { ...expected, __proto__: null, host: 'a, b' });
  }), { joinDuplicateHeaders: true });
});

test('changes to rawHeaders are visible in headers', async () => {
  await receive(request('Host: a', 'X-A: 1'), common.mustCall((req) => {
    req.rawHeaders[3] = '2';
    assert.strictEqual(req.headers['x-a'], '2');
  }));
  await receive(request('Host: a', 'X-A: 1'), common.mustCall((req) => {
    req.rawHeaders = ['Host', 'b', 'X-B', '3', 'X-C', '4'];
    assert.deepStrictEqual(req.headers, { '__proto__': null, 'host': 'b', 'x-b': '3', 'x-c': '4' });
  }));
});

test('overridden _addHeaderLine and _addHeaderLines are called', async () => {
  class Line extends http.IncomingMessage {
    _addHeaderLine(field, value, dest) {
      super._addHeaderLine(field, `${value}!`, dest);
    }
  }
  await receive(request('Host: a'), common.mustCall((req) => {
    assert.strictEqual(req.headers.host, 'a!');
  }), { IncomingMessage: Line });

  const calls = [];
  class Lines extends http.IncomingMessage {
    _addHeaderLines(headers, n) {
      calls.push([headers, n]);
      super._addHeaderLines(headers, n);
    }
  }
  await receive(request('Host: a'), common.mustCall((req) => {
    assert.strictEqual(req.headers.host, 'a');
    assert.deepStrictEqual(calls, [[['Host', 'a', 'Connection', 'close'], 4]]);
  }), { IncomingMessage: Lines });

  class Eager extends http.IncomingMessage {
    constructor(socket) {
      super(socket);
      this.headers['x-eager'] = '1';
    }
  }
  await receive(request('Host: a'), common.mustCall((req) => {
    assert.strictEqual(req.headers['x-eager'], '1');
    assert.strictEqual(req.headers.host, 'a');
  }), { IncomingMessage: Eager });
});

test('many and long headers', async () => {
  for (const count of [28, 29, 30, 31, 40, 100]) {
    const lines = Array.from({ length: count }, (_, i) => `X-H${i}: v${i}`);
    await receive(request('Host: a', ...lines), common.mustCall((req) => {
      assert.strictEqual(req.rawHeaders.length, (count + 2) * 2);
      for (let i = 0; i < count; i++)
        assert.strictEqual(req.headers[`x-h${i}`], `v${i}`);
    }));
  }
  for (const length of [255, 256, 65535, 65536]) {
    await receive(request('Host: a', `X-Long: ${'a'.repeat(length)}`), common.mustCall((req) => {
      assert.strictEqual(req.headers['x-long'], 'a'.repeat(length));
    }), { maxHeaderSize: 100_000 });
    await receive(request('Host: a', `X-${'n'.repeat(length - 2)}: b`), common.mustCall((req) => {
      assert.strictEqual(req.headers[`x-${'n'.repeat(length - 2)}`], 'b');
    }), { maxHeaderSize: 100_000 });
  }
});

test('headers stay readable after the parser has moved on', async () => {
  const requests = [];
  const server = http.createServer(common.mustCall((req, res) => {
    requests.push(req);
    res.end();
  }, 3));
  server.listen(0);
  await once(server, 'listening');
  const socket = net.connect(server.address().port);
  socket.end([1, 2, 3].map((i) => `GET / HTTP/1.1\r\nHost: host-${i}\r\nX-Id: ${i}\r\n\r\n`).join(''));
  socket.resume();
  await once(socket, 'close');
  server.close();
  assert.deepStrictEqual(requests.map((req) => req.headers), [1, 2, 3].map((i) => (
    { '__proto__': null, 'host': `host-${i}`, 'x-id': `${i}` })));
  assert.deepStrictEqual(requests[0].rawHeaders, ['Host', 'host-1', 'X-Id', '1']);
});

test('a keep-alive agent honors the Keep-Alive header of the response', async () => {
  const cases = [['Keep-Alive', 100, true], ['KEEP-Alive', 1, false], ['keep-alive', 1, false]];
  for (const [name, timeout, reused] of cases) {
    const server = http.createServer(common.mustCall((req, res) => {
      res.writeHead(200, ['Connection', 'keep-alive', name, `timeout=${timeout}`, 'Content-Length', '0']);
      res.end();
    }));
    server.listen(0);
    await once(server, 'listening');
    const agent = new http.Agent({ keepAlive: true });
    const req = http.get({ port: server.address().port, agent });
    const [res] = await once(req, 'response');
    res.resume();
    await once(req, 'close');
    await new Promise(setImmediate);
    assert.strictEqual(Object.keys(agent.freeSockets).length === 1, reused);
    assert.strictEqual(res.headers['keep-alive'], `timeout=${timeout}`);
    agent.destroy();
    server.close();
    await once(server, 'close');
  }
});

test('the parser passes an array unless told otherwise', () => {
  for (const [pack, type] of [[undefined, 'object'], [false, 'object'], [true, 'string']]) {
    const parser = new HTTPParser();
    if (pack === undefined)
      parser.initialize(HTTPParser.REQUEST, {});
    else
      parser.initialize(HTTPParser.REQUEST, {}, 0, 0, undefined, 0, pack);
    parser[HTTPParser.kOnHeadersComplete | 0] = common.mustCall((major, minor, headers) => {
      assert.strictEqual(typeof headers, type);
    });
    parser.execute(Buffer.from('GET / HTTP/1.1\r\nHost: a\r\n\r\n'));
    parser.close();
  }
});

test('IncomingMessage without a parser', () => {
  const message = new http.IncomingMessage();
  assert.deepStrictEqual(message.rawHeaders, []);
  assert.deepStrictEqual(message.headers, { __proto__: null });
  message.rawHeaders.push('a', 'b');
  assert.deepStrictEqual(message.rawHeaders, ['a', 'b']);
});
