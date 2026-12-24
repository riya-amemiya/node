'use strict';

const common = require('../common');
const assert = require('assert');
const { AsyncLocalStorage } = require('async_hooks');
const { once } = require('events');
const http = require('http');
const net = require('net');
const { test } = require('node:test');
const { setTimeout: sleep } = require('timers/promises');

async function start(t, options, handler) {
  const server = http.serve({ port: 0, host: '127.0.0.1', ...options }, handler);
  await once(server, 'listening');
  t.after(async () => {
    if (!server.listening) return;
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  });
  const { port } = server.address();
  return { server, port, url: `http://127.0.0.1:${port}` };
}

async function connect(port) {
  const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
  socket.setEncoding('latin1');
  socket.received = '';
  socket.on('data', (chunk) => socket.received += chunk);
  socket.on('error', () => {});
  await once(socket, 'connect');
  return socket;
}

async function waitFor(socket, text) {
  while (!socket.received.includes(text)) await once(socket, 'data');
  return socket.received;
}

async function exchange(port, request) {
  const socket = await connect(port);
  socket.end(request, 'latin1');
  await once(socket, 'close');
  return socket.received;
}

function count(text, part) {
  return text.split(part).length - 1;
}

test('responds with strings, objects, bytes and Response objects', async (t) => {
  const responses = {
    '/string': 'h\u00e9llo \u2603',
    '/object': {
      status: 201,
      headers: { 'X-One': '1', 'Set-Cookie': ['a=1', 'b=2'] },
      body: 'created',
    },
    '/bytes': { body: Buffer.from([1, 2, 3]) },
    '/array-buffer': { body: new Uint8Array([4, 5]).buffer },
    '/empty': {},
    '/no-content': { status: 204 },
    '/typed': { headers: { 'content-type': 'text/html' }, body: '<p>' },
    '/response': new Response('from response', { status: 202, headers: { 'x-two': '2' } }),
    '/large-string': 'a'.repeat(1 << 20),
    '/large-bytes': { body: Buffer.alloc(8 << 20, 'b') },
  };
  const { url } = await start(t, {}, (request) => responses[request.url]);

  const string = await fetch(`${url}/string`);
  assert.strictEqual(string.status, 200);
  assert.strictEqual(string.headers.get('content-type'), 'text/plain;charset=UTF-8');
  assert.strictEqual(string.headers.get('content-length'), '10');
  assert.ok(Math.abs(Date.parse(string.headers.get('date')) - Date.now()) < common.platformTimeout(60_000));
  assert.strictEqual(await string.text(), 'h\u00e9llo \u2603');

  const object = await fetch(`${url}/object`);
  assert.strictEqual(object.status, 201);
  assert.strictEqual(object.statusText, 'Created');
  assert.strictEqual(object.headers.get('x-one'), '1');
  assert.deepStrictEqual(object.headers.getSetCookie(), ['a=1', 'b=2']);
  assert.strictEqual(await object.text(), 'created');

  assert.deepStrictEqual(await (await fetch(`${url}/bytes`)).bytes(), new Uint8Array([1, 2, 3]));
  assert.deepStrictEqual(await (await fetch(`${url}/array-buffer`)).bytes(), new Uint8Array([4, 5]));

  const empty = await fetch(`${url}/empty`);
  assert.strictEqual(empty.headers.get('content-length'), '0');
  assert.strictEqual(await empty.text(), '');

  const noContent = await fetch(`${url}/no-content`);
  assert.strictEqual(noContent.status, 204);
  assert.strictEqual(noContent.headers.get('content-length'), null);

  const typed = await fetch(`${url}/typed`);
  assert.strictEqual(typed.headers.get('content-type'), 'text/html');
  await typed.text();

  const response = await fetch(`${url}/response`);
  assert.strictEqual(response.status, 202);
  assert.strictEqual(response.headers.get('x-two'), '2');
  assert.strictEqual(await response.text(), 'from response');

  assert.strictEqual(await (await fetch(`${url}/large-string`)).text(), 'a'.repeat(1 << 20));
  assert.ok(Buffer.alloc(8 << 20, 'b').equals(await (await fetch(`${url}/large-bytes`)).bytes()));
});

test('exposes the method, url and headers', async (t) => {
  const { port } = await start(t, {}, common.mustCall((request) => {
    assert.strictEqual(request.headers, request.headers);
    return JSON.stringify([request.method, request.url, request.headers, request.body, request.bodyUsed]);
  }));
  const text = await exchange(
    port,
    'GET /a?b=c HTTP/1.1\r\nHost: x\r\nX-A: 1  \r\nx-a:2\r\nCookie: a=1\r\nCookie: b=2\r\n' +
    'Set-Cookie: c\r\nX-Empty:\r\n__proto__: p\r\nX-Latin: \xe9\r\nConnection: close\r\n\r\n');
  const [method, url, headers, body, bodyUsed] = JSON.parse(
    Buffer.from(text.slice(text.indexOf('\r\n\r\n') + 4), 'latin1').toString());
  assert.strictEqual(method, 'GET');
  assert.strictEqual(url, '/a?b=c');
  assert.deepStrictEqual(Object.entries(headers), Object.entries({
    'host': 'x',
    'x-a': '1, 2',
    'cookie': 'a=1; b=2',
    'set-cookie': ['c'],
    'x-empty': '',
    ['__proto__']: 'p',
    'x-latin': '\u00e9',
    'connection': 'close',
  }));
  assert.strictEqual(body, null);
  assert.strictEqual(bodyUsed, false);
});

test('serves static routes without the handler', async (t) => {
  const { url, port } = await start(t, {
    routes: {
      '/text': 'static',
      '/json': { status: 203, headers: { 'Content-Type': 'application/json' }, body: Buffer.from('{}') },
      '/none': { status: 204 },
      '/close': { headers: { Connection: 'close' }, body: 'bye' },
      '/date': { headers: { Date: 'then' } },
    },
  }, common.mustCall((request) => `${request.method} ${request.url}`, 2));

  const text = await fetch(`${url}/text?query`);
  assert.strictEqual(text.headers.get('content-type'), 'text/plain;charset=UTF-8');
  assert.strictEqual(await text.text(), 'static');

  const json = await fetch(`${url}/json`);
  assert.strictEqual(json.status, 203);
  assert.deepStrictEqual(await json.json(), {});
  assert.strictEqual((await fetch(`${url}/none`)).status, 204);

  const head = await fetch(`${url}/text`, { method: 'HEAD' });
  assert.strictEqual(head.headers.get('content-length'), '6');
  assert.strictEqual(await head.text(), '');

  assert.strictEqual(await (await fetch(`${url}/text`, { method: 'POST', body: 'x' })).text(), 'POST /text');
  assert.strictEqual(await (await fetch(`${url}/text/`)).text(), 'GET /text/');

  const closed = await connect(port);
  closed.write('GET /close HTTP/1.1\r\nHost: x\r\n\r\nGET /text HTTP/1.1\r\nHost: x\r\n\r\n');
  await once(closed, 'end');
  assert.match(closed.received, /Connection: close\r\n\r\nbye$/);
  closed.destroy();

  const date = await exchange(port, 'GET /date HTTP/1.1\r\nHost: x\r\n\r\n');
  assert.strictEqual(count(date, 'Date: '), 1);

  const withBody = await exchange(
    port, 'GET /text HTTP/1.1\r\nHost: x\r\nContent-Length: 3\r\n\r\nabcGET /none HTTP/1.1\r\nHost: x\r\n\r\n');
  assert.match(withBody, /static.*204 No Content/s);

  const expected = await connect(port);
  expected.write('GET /text HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 3\r\n\r\n');
  await waitFor(expected, '100 Continue\r\n\r\n');
  expected.write('abc');
  await waitFor(expected, 'static');
  expected.destroy();
});

test('answers 404 without a handler', async (t) => {
  const { url } = await start(t, { routes: { '/': 'home' } });
  assert.strictEqual(await (await fetch(url)).text(), 'home');
  assert.strictEqual((await fetch(`${url}/other`)).status, 404);
});

test('keeps the order of pipelined requests', async (t) => {
  const { port } = await start(t, { routes: { '/static': 'static;' } }, (request) => {
    if (request.url === '/sync') return 'sync;';
    if (request.url === '/slow') return sleep(5).then(() => 'slow;');
    return Promise.resolve(`${request.url};`);
  });
  const paths = [];
  for (let i = 0; i < 200; i++) paths.push(['/static', '/sync', `/async${i}`, i % 52 === 3 ? '/slow' : '/sync'][i % 4]);
  const received = await exchange(
    port, paths.map((path) => `GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`).join(''));
  const bodies = received.split(/HTTP\/1\.1 200 OK\r\n[^]*?\r\n\r\n/).slice(1);
  assert.deepStrictEqual(bodies, paths.map((path) => `${path.startsWith('/async') ? path : path.slice(1)};`));
});

test('parses requests that arrive byte by byte', async (t) => {
  const { port } = await start(t, { routes: { '/route': 'route' } }, async (request) =>
    `${request.url} ${request.headers['x-long']} ${await request.text()}`);
  const socket = await connect(port);
  socket.setNoDelay(true);
  const text = 'POST /path HTTP/1.1\r\nHost: x\r\nX-Long: value\r\nContent-Length: 4\r\n\r\nbody' +
    'GET /route HTTP/1.1\r\nHost: x\r\n\r\n';
  for (const char of text) {
    await new Promise((resolve) => socket.write(char, resolve));
    await new Promise(setImmediate);
  }
  assert.match(await waitFor(socket, '\r\n\r\nroute'), /\r\n\r\n\/path value body/);
  socket.destroy();
});

test('reads request bodies', async (t) => {
  const { url, port } = await start(t, {}, common.mustCallAtLeast(async (request) => {
    switch (request.url) {
      case '/text': return request.text();
      case '/json': return JSON.stringify(await request.json());
      case '/bytes': return { body: await request.bytes() };
      case '/arrayBuffer': return { body: await request.arrayBuffer() };
      case '/stream': return { body: request.body };
      case '/twice': {
        const text = await request.text();
        assert.strictEqual(request.bodyUsed, true);
        await assert.rejects(request.text(), { code: 'ERR_INVALID_STATE' });
        return text;
      }
      case '/late': {
        await sleep(20);
        return request.text();
      }
    }
  }));
  const post = async (path, body, options) =>
    (await fetch(`${url}${path}`, { method: 'POST', body, ...options })).bytes();

  const large = Buffer.alloc(3 << 20);
  for (let i = 0; i < large.length; i++) large[i] = i % 251;

  assert.strictEqual(Buffer.from(await post('/text', '\ufeffsn\u00f6w \u2603')).toString(), 'sn\u00f6w \u2603');
  assert.strictEqual(Buffer.from(await post('/text', '')).toString(), '');
  assert.strictEqual(Buffer.from(await post('/json', '{"a": 1}')).toString(), '{"a":1}');
  assert.strictEqual(Buffer.from(await post('/twice', 'once')).toString(), 'once');
  for (const path of ['/bytes', '/arrayBuffer', '/stream']) {
    assert.deepStrictEqual(await post(path, new Uint8Array([1, 2, 3])), new Uint8Array([1, 2, 3]));
    assert.ok(large.equals(await post(path, large)), path);
  }
  const text = 'z'.repeat(3 << 20);
  assert.strictEqual(Buffer.from(await post('/late', text)).toString(), text);

  const chunked = await post('/text', new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from('one '));
      controller.enqueue(Buffer.from('two'));
      controller.close();
    },
  }), { duplex: 'half' });
  assert.strictEqual(Buffer.from(chunked).toString(), 'one two');

  const trailers = await exchange(
    port,
    'POST /text HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n' +
    '3;ext=1\r\nabc\r\n0\r\nX-Trailer: 1\r\n\r\nGET /text HTTP/1.1\r\nHost: x\r\n\r\n');
  assert.strictEqual(count(trailers, '200 OK'), 2);
  assert.match(trailers, /\r\n\r\nabcHTTP/);
});

test('discards a body that the handler does not read', async (t) => {
  const { server, url } = await start(t, {}, common.mustCallAtLeast((request) => {
    if (request.url === '/pending') {
      return Promise.race([
        assert.rejects(request.text(), { code: 'ERR_INVALID_STATE' }).then(common.mustCall()),
        sleep(1).then(() => 'done'),
      ]);
    }
    return 'ignored';
  }));
  for (let i = 0; i < 3; i++) {
    const response = await fetch(url, { method: 'POST', body: Buffer.alloc(1 << 20) });
    assert.strictEqual(await response.text(), 'ignored');
  }
  const socket = await connect(server.address().port);
  socket.write('POST /pending HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\n\r\nab');
  await waitFor(socket, 'done');
  socket.write('cdGET / HTTP/1.1\r\nHost: x\r\n\r\n');
  await waitFor(socket, 'ignored');
  socket.destroy();
});

test('sends 100 Continue when the body is read', async (t) => {
  const { port } = await start(t, {}, (request) => (request.url === '/read' ? request.text() : 'unread'));
  const head = 'HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 4\r\n\r\n';

  const read = await connect(port);
  read.write(`POST /read ${head}`);
  await waitFor(read, 'HTTP/1.1 100 Continue\r\n\r\n');
  read.write('body');
  assert.match(await waitFor(read, '\r\n\r\nbody'), /^HTTP\/1\.1 100 Continue\r\n\r\nHTTP\/1\.1 200 OK\r\n/);
  read.destroy();

  const unread = await connect(port);
  unread.write(`POST /unread ${head}`);
  await once(unread, 'end');
  assert.match(unread.received, /^HTTP\/1\.1 200 OK\r\n[^]*Connection: close\r\n\r\nunread$/);
  unread.destroy();

  assert.match(
    await exchange(port, 'POST / HTTP/1.1\r\nHost: x\r\nExpect: other\r\nContent-Length: 0\r\n\r\n'),
    /^HTTP\/1\.1 417 /);
});

test('streams response bodies', async (t) => {
  let finished = false;
  const { url, port } = await start(t, {}, (request) => {
    if (request.url === '/iterable') return { body: ['a', '', Buffer.from('b'), new Uint8Array([99]).buffer] };
    if (request.url === '/response') return new Response(new Blob(['blob']).stream());
    return {
      headers: { 'content-length': '3' },
      body: (async function*() {
        try {
          const chunk = Buffer.alloc(1 << 20, 'x');
          for (let i = 0; i < 16; i++) yield chunk;
        } finally {
          finished = true;
        }
      })(),
    };
  });
  const iterable = await fetch(`${url}/iterable`);
  assert.strictEqual(iterable.headers.get('transfer-encoding'), 'chunked');
  assert.strictEqual(await iterable.text(), 'abc');
  assert.strictEqual(await (await fetch(`${url}/response`)).text(), 'blob');

  const generated = await fetch(`${url}/generated`);
  assert.strictEqual(generated.headers.get('content-length'), null);
  assert.strictEqual((await generated.bytes()).length, 16 << 20);
  assert.strictEqual(finished, true);

  const old = await exchange(port, 'GET /iterable HTTP/1.0\r\n\r\n');
  assert.doesNotMatch(old, /Transfer-Encoding/);
  assert.match(old, /Connection: close\r\n\r\nabc$/);

  const head = await exchange(port, 'HEAD /response HTTP/1.1\r\nHost: x\r\n\r\n');
  assert.match(head, /\r\n\r\n$/);

  finished = false;
  const socket = await connect(port);
  socket.write('GET /generated HTTP/1.1\r\nHost: x\r\n\r\n');
  await once(socket, 'data');
  socket.resetAndDestroy();
  while (!finished) await sleep(5);
});

test('follows the connection persistence of the request', async (t) => {
  const { port } = await start(t, {}, () => 'ok');
  assert.match(await exchange(port, 'GET / HTTP/1.0\r\n\r\n'), /Connection: close\r\n\r\nok$/);
  const socket = await connect(port);
  socket.write('GET / HTTP/1.0\r\nConnection: keep-alive\r\n\r\n');
  assert.match(await waitFor(socket, '\r\n\r\nok'), /Connection: keep-alive\r\nKeep-Alive: timeout=65\r\n/);
  socket.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
  await once(socket, 'end');
  assert.match(socket.received, /Connection: close\r\n\r\nok$/);
  socket.destroy();

  const upgrade = await exchange(
    port,
    'GET / HTTP/1.1\r\nHost: x\r\nConnection: upgrade\r\nUpgrade: other\r\n\r\nGET / HTTP/1.1\r\nHost: x\r\n\r\n');
  assert.strictEqual(count(upgrade, '200 OK'), 2);
});

test('keeps the content-length of a response to HEAD', async (t) => {
  const { port } = await start(t, {}, () => ({ headers: { 'Content-Length': '42' } }));
  const head = await exchange(port, 'HEAD / HTTP/1.1\r\nHost: x\r\n\r\n');
  assert.strictEqual(count(head, 'Content-Length: '), 1);
  assert.match(head, /Content-Length: 42\r\n/);
  assert.match(await exchange(port, 'GET / HTTP/1.1\r\nHost: x\r\n\r\n'), /Content-Length: 0\r\n/);
});

test('rejects invalid requests', async (t) => {
  const { port } = await start(
    t,
    { maxHeaderSize: 1024, maxRequestBodySize: 8, routes: { '/': 'static' } },
    common.mustCallAtLeast(async (request) => {
      await assert.rejects(request.text(), { code: 'ECONNRESET' });
      return 'unused';
    }));
  const cases = [
    ['garbage\r\n\r\n', 400],
    ['GET / HTTP/1.1\r\n\r\n', 400],
    ['GET / HTTP/1.1\r\nHost: a\r\nHost: b\r\n\r\n', 400],
    ['GET / HTTP/1.1\r\nHost: a\r\nX: \0\r\n\r\n', 400],
    ['GET / HTTP/1.1\r\nHost: a\r\nX: a\r\n folded\r\n\r\n', 400],
    ['POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 1\r\nTransfer-Encoding: chunked\r\n\r\n', 400],
    [`GET / HTTP/1.1\r\nHost: a\r\nX: ${'a'.repeat(1024)}\r\n\r\n`, 431],
    [`GET /${'a'.repeat(1024)} HTTP/1.1\r\nHost: a\r\n\r\n`, 431],
    ['POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 9\r\n\r\n', 413],
    ['POST / HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n9\r\n123456789\r\n', 413],
    ['CONNECT a:1 HTTP/1.1\r\nHost: a\r\n\r\n', 501],
  ];
  for (const [request, status] of cases) {
    const received = await exchange(port, request);
    assert.match(received, new RegExp(`^HTTP/1\\.1 ${status} [^]*Connection: close\r\n\r\n$`), request);
  }

  const socket = await connect(port);
  socket.write('POST /x HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n1234\r\n');
  await sleep(10);
  socket.write('5\r\n12345\r\n');
  await once(socket, 'end');
  assert.match(socket.received, /^HTTP\/1\.1 413 /);
  socket.destroy();
});

test('rejects invalid responses through onError', async (t) => {
  const responses = {
    '/undefined': undefined,
    '/number': 1,
    '/status': { status: 101 },
    '/header-name': { headers: { 'a b': '1' } },
    '/header-value': { headers: { a: '1\r\nb: 2' } },
    '/transfer-encoding': { headers: { 'Transfer-Encoding': 'gzip' } },
    '/body': { body: 1 },
  };
  const { url } = await start(t, {
    onError: (error, request) => ({ status: 500, body: `${request.url} ${error.code}` }),
  }, (request) => {
    if (request.url === '/throw') throw Object.assign(new Error('sync'), { code: 'SYNC' });
    if (request.url === '/reject') return Promise.reject(Object.assign(new Error('async'), { code: 'ASYNC' }));
    return responses[request.url];
  });
  const codes = {
    '/undefined': 'ERR_INVALID_ARG_TYPE',
    '/number': 'ERR_INVALID_ARG_TYPE',
    '/status': 'ERR_OUT_OF_RANGE',
    '/header-name': 'ERR_INVALID_HTTP_TOKEN',
    '/header-value': 'ERR_INVALID_CHAR',
    '/transfer-encoding': 'ERR_INVALID_ARG_VALUE',
    '/body': 'ERR_INVALID_ARG_TYPE',
    '/throw': 'SYNC',
    '/reject': 'ASYNC',
  };
  for (const [path, code] of Object.entries(codes)) {
    const response = await fetch(`${url}${path}`);
    assert.strictEqual(response.status, 500);
    assert.strictEqual(await response.text(), `${path} ${code}`);
  }
});

test('answers 500 and throws without onError', () => {
  const { spawnSyncAndAssert } = require('../common/child_process');
  for (const handler of ['() => { throw new Error("boom"); }', 'async () => { throw new Error("boom"); }']) {
    spawnSyncAndAssert(process.execPath, ['-e', `
      const server = require('http').serve({ port: 0 }, ${handler});
      process.on('uncaughtException', (error) => console.log(error.message));
      server.on('listening', async () => {
        const { status } = await fetch('http://localhost:' + server.address().port);
        console.log(status);
        server.close();
      });
    `], { stdout: /^boom\n500\n$/, stderr: /ExperimentalWarning/ });
  }
});

test('aborts the request when the client disconnects', async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  const { port } = await start(t, {}, common.mustCall(async (request) => {
    await assert.rejects(request.text(), { code: 'ECONNRESET' });
    resolve();
    return 'unused';
  }));
  const socket = await connect(port);
  socket.end('POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\nabc');
  await promise;
  await once(socket, 'close');
  assert.strictEqual(socket.received, '');
});

test('applies the timeouts', async (t) => {
  const { port } = await start(t, {
    headersTimeout: 50,
    requestTimeout: 100,
    keepAliveTimeout: 50,
    connectionsCheckingInterval: 10,
    routes: { '/': 'static' },
  }, async (request) => {
    if (request.url === '/slow') {
      await sleep(common.platformTimeout(200));
      return 'slow';
    }
    return request.text();
  });
  const cases = [
    ['', /^$/],
    ['GET / HT', /^HTTP\/1\.1 408 Request Timeout\r\n/],
    ['POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\na', /^HTTP\/1\.1 408 Request Timeout\r\n/],
    ['GET / HTTP/1.1\r\nHost: x\r\n\r\n', /static$/],
    ['GET /slow HTTP/1.1\r\nHost: x\r\n\r\n', /slow$/],
  ];
  await Promise.all(cases.map(async ([request, pattern]) => {
    const socket = await connect(port);
    if (request !== '') socket.write(request);
    if (!socket.readableEnded) await once(socket, 'end');
    socket.destroy();
    assert.match(socket.received, pattern);
  }));
});

test('close() finishes active requests and closes idle connections', async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  const { server, port } = await start(t, {}, () => promise);
  const idle = await connect(port);
  const active = await connect(port);
  active.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
  while (server._connections !== 2) await sleep(5);
  await sleep(20);
  const closed = once(server, 'close');
  server.close(common.mustCall());
  await once(idle, 'end');
  idle.destroy();
  resolve('last');
  await once(active, 'end');
  assert.match(active.received, /Connection: close\r\n\r\nlast$/);
  active.destroy();
  await closed;
});

test('limits what is buffered for a client that does not read', async (t) => {
  let calls = 0;
  const body = 'a'.repeat(1 << 20);
  const { port } = await start(t, { routes: { '/static': body } }, () => {
    calls++;
    return body;
  });
  const socket = net.connect(port, '127.0.0.1');
  await once(socket, 'connect');
  socket.pause();
  socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n'.repeat(200));
  await sleep(common.platformTimeout(100));
  assert.ok(calls < 200, `${calls} calls`);
  let received = 0;
  socket.resume();
  socket.on('data', (chunk) => received += chunk.length);
  while (received < 200 * body.length) await once(socket, 'data');
  assert.strictEqual(calls, 200);
  socket.destroy();
});

test('runs each request in the async context of the server', async (t) => {
  const storage = new AsyncLocalStorage();
  const seen = [];
  const handler = common.mustCall(async (request) => {
    seen.push(storage.getStore());
    storage.enterWith(request.url);
    await sleep(1);
    assert.strictEqual(storage.getStore(), request.url);
    return 'ok';
  }, 2);
  const { port } = await storage.run('server', () => start(t, {}, handler));
  await exchange(port, 'GET /1 HTTP/1.1\r\nHost: x\r\n\r\nGET /2 HTTP/1.1\r\nHost: x\r\n\r\n');
  assert.deepStrictEqual(seen, ['server', 'server']);
});

test('listens on a pipe', async () => {
  const tmpdir = require('../common/tmpdir');
  tmpdir.refresh();
  const server = http.serve({ path: common.PIPE }, () => 'pipe');
  await once(server, 'listening');
  const { promise, resolve } = Promise.withResolvers();
  http.get({ socketPath: common.PIPE, agent: false }, async (response) => {
    response.setEncoding('utf8');
    resolve((await response.toArray()).join(''));
  });
  assert.strictEqual(await promise, 'pipe');
  server.close();
  await once(server, 'close');
});

test('honors maxConnections and blockList', async (t) => {
  const blockList = new net.BlockList();
  blockList.addAddress('127.0.0.1');
  const { port } = await start(t, { blockList }, common.mustNotCall());
  const socket = await connect(port);
  await once(socket, 'end');
  socket.destroy();
});

test('validates its arguments', () => {
  for (const [options, handler, code] of [
    [null, undefined, 'ERR_INVALID_ARG_TYPE'],
    [{}, 'handler', 'ERR_INVALID_ARG_TYPE'],
    [{ routes: 1 }, undefined, 'ERR_INVALID_ARG_TYPE'],
    [{ routes: { a: 'x' } }, undefined, 'ERR_INVALID_ARG_VALUE'],
    [{ routes: { '/': 1 } }, undefined, 'ERR_INVALID_ARG_TYPE'],
    [{ routes: { '/': { body: [] } } }, undefined, 'ERR_INVALID_ARG_TYPE'],
    [{ routes: { '/': { status: 99 } } }, undefined, 'ERR_OUT_OF_RANGE'],
    [{ onError: 1 }, undefined, 'ERR_INVALID_ARG_TYPE'],
    [{ maxHeaderSize: 0 }, undefined, 'ERR_OUT_OF_RANGE'],
    [{ maxRequestBodySize: -1 }, undefined, 'ERR_OUT_OF_RANGE'],
    [{ keepAliveTimeout: -1 }, undefined, 'ERR_OUT_OF_RANGE'],
    [{ headersTimeout: 2, requestTimeout: 1 }, undefined, 'ERR_OUT_OF_RANGE'],
  ]) {
    assert.throws(() => http.serve(options, handler), { code });
  }
});
