import '../common/index.mjs';
import assert from 'node:assert';
import { once } from 'node:events';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';

const large = '1'.repeat(1024 * 1024);

const routes = {
  '/single': (res) => res.end('{"a":1}'),
  '/large': (res) => res.end(large),
  '/empty': (res) => res.end(),
  '/chunked': (res) => {
    res.write('{"a"');
    setImmediate(() => res.end(':1}'));
  },
  '/gzip': (res) => {
    res.setHeader('Content-Encoding', 'gzip');
    res.end(gzipSync(large));
  },
  '/invalid-gzip': (res) => {
    res.setHeader('Content-Encoding', 'gzip');
    res.end('not gzip');
  },
  '/truncated': (res) => {
    res.setHeader('Content-Length', 100);
    res.write('partial', () => res.destroy());
  },
  '/pending': (res) => res.write('partial'),
};

describe('consuming a fetch response body', () => {
  const server = http.createServer((req, res) => routes[req.url](res));
  const get = (path, init) =>
    fetch(`http://127.0.0.1:${server.address().port}${path}`, init);

  before(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  });

  after(() => {
    server.closeAllConnections();
    server.close();
  });

  it('reads a single chunk with text()', async () => {
    assert.strictEqual(await (await get('/single')).text(), '{"a":1}');
  });

  it('reads a single chunk with json()', async () => {
    assert.deepStrictEqual(await (await get('/single')).json(), { a: 1 });
  });

  it('reads a single chunk into an exactly sized ArrayBuffer', async () => {
    const buffer = await (await get('/single')).arrayBuffer();
    assert.strictEqual(buffer.byteLength, 7);
    assert.strictEqual(Buffer.from(buffer).toString(), '{"a":1}');
  });

  it('joins small chunks with text()', async () => {
    assert.strictEqual(await (await get('/chunked')).text(), '{"a":1}');
  });

  it('joins small chunks into an exactly sized ArrayBuffer', async () => {
    const buffer = await (await get('/chunked')).arrayBuffer();
    assert.strictEqual(buffer.byteLength, 7);
    assert.strictEqual(Buffer.from(buffer).toString(), '{"a":1}');
  });

  it('joins small chunks into an exactly sized Uint8Array', async () => {
    const bytes = await (await get('/chunked')).bytes();
    assert.strictEqual(Object.getPrototypeOf(bytes), Uint8Array.prototype);
    assert.strictEqual(bytes.buffer.byteLength, 7);
  });

  it('reads a large body with text()', async () => {
    assert.strictEqual(await (await get('/large')).text(), large);
  });

  it('reads a large body into a transferable ArrayBuffer', async () => {
    const buffer = await (await get('/large')).arrayBuffer();
    assert.strictEqual(Buffer.from(buffer).toString(), large);
    assert.strictEqual(structuredClone(buffer, { transfer: [buffer] }).byteLength,
                       large.length);
  });

  it('reads a large body with bytes()', async () => {
    const bytes = await (await get('/large')).bytes();
    assert.strictEqual(Object.getPrototypeOf(bytes), Uint8Array.prototype);
    assert.strictEqual(Buffer.from(bytes).toString(), large);
  });

  it('reads a large body with blob()', async () => {
    assert.strictEqual((await (await get('/large')).blob()).size, large.length);
  });

  it('reads an empty body', async () => {
    assert.strictEqual(await (await get('/empty')).text(), '');
  });

  it('decodes a compressed body', async () => {
    assert.strictEqual(await (await get('/gzip')).text(), large);
  });

  it('marks the body as used and locked', async () => {
    const response = await get('/chunked');
    const promise = response.text();
    assert.strictEqual(response.bodyUsed, true);
    assert.strictEqual(response.body.locked, true);
    await assert.rejects(response.text(), TypeError);
    assert.strictEqual(await promise, '{"a":1}');
  });

  it('reads the body after an unused reader is released', async () => {
    const response = await get('/chunked');
    response.body.getReader().releaseLock();
    assert.strictEqual(await response.text(), '{"a":1}');
  });

  it('reads both branches of a cloned response', async () => {
    const response = await get('/chunked');
    const clone = response.clone();
    assert.deepStrictEqual(await Promise.all([response.text(), clone.text()]),
                           ['{"a":1}', '{"a":1}']);
  });

  it('rejects when the content coding is invalid', async () => {
    await assert.rejects((await get('/invalid-gzip')).text(), {
      name: 'TypeError',
      message: 'terminated',
    });
  });

  it('rejects when the connection closes early', async () => {
    await assert.rejects((await get('/truncated')).arrayBuffer(), {
      name: 'TypeError',
      message: 'terminated',
    });
  });

  it('rejects with the abort reason', async () => {
    const controller = new AbortController();
    const reason = new Error('stop');
    const response = await get('/pending', { signal: controller.signal });
    const promise = response.text();
    setImmediate(() => controller.abort(reason));
    await assert.rejects(promise, reason);
  });

  it('rejects when the dispatcher aborts the response itself', async () => {
    const cause = new Error('dispatcher');
    const responseController = {
      aborted: false,
      rawHeaders: [],
      abort() {},
      pause() {},
      resume() {},
    };
    const { promise: failed, resolve: fail } = Promise.withResolvers();
    const dispatcher = {
      dispatch(options, handler) {
        handler.onRequestStart(responseController, {});
        handler.onResponseStart(responseController, 200, {}, 'OK');
        handler.onResponseData(responseController, Buffer.from('partial'));
        failed.then(() => {
          responseController.aborted = true;
          handler.onResponseError(responseController, cause);
        });
        return true;
      },
    };
    const promise = (await get('/single', { dispatcher })).text();
    setImmediate(fail);
    await assert.rejects(promise, {
      name: 'TypeError',
      message: 'terminated',
      cause,
    });
  });
});
