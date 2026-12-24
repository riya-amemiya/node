// Flags: --expose-internals
'use strict';

const common = require('../common');
const assert = require('assert');
const http = require('http');
const net = require('net');
const { test } = require('node:test');
const { internalBinding } = require('internal/test/binding');
const { HTTPParser } = internalBinding('http_parser');

const kOnHeadersComplete = HTTPParser.kOnHeadersComplete | 0;
const kOnBody = HTTPParser.kOnBody | 0;
const kOnMessageComplete = HTTPParser.kOnMessageComplete | 0;
const kOnExecute = HTTPParser.kOnExecute | 0;
const kMessageCompleted = HTTPParser.kMessageCompleted | 0;
const kBodyWithMessageComplete = HTTPParser.kBodyWithMessageComplete | 0;

const get = 'GET / HTTP/1.1\r\nHost: a\r\n\r\n';
const post = 'POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 4\r\n\r\nbody';

function parse(input, headersCompleteResult) {
  const parser = new HTTPParser();
  const calls = [];
  parser.initialize(HTTPParser.REQUEST, {});
  parser[kOnHeadersComplete] = (...args) => {
    calls.push(['headers', args[9]]);
    return headersCompleteResult;
  };
  parser[kOnBody] = (body) => { calls.push(['body', `${body}`]); };
  parser[kOnMessageComplete] = (...args) => {
    calls.push(['complete', ...args.map(String)]);
  };
  assert.strictEqual(parser.execute(Buffer.from(input)), input.length);
  return calls;
}

async function exchange(writes, responses, onRequest) {
  const executed = [];
  const server = http.createServer(onRequest);
  server.on('connection', common.mustCall((socket) => {
    const { parser } = socket;
    const onExecute = parser[kOnExecute];
    parser[kOnExecute] = (ret) => {
      executed.push(ret);
      return onExecute(ret);
    };
  }));
  await new Promise((resolve) => server.listen(0, resolve));

  const output = await new Promise((resolve, reject) => {
    const client = net.connect(server.address().port);
    let received = '';
    client.setEncoding('latin1');
    client.on('error', reject);
    client.on('close', () => resolve(received));
    client.on('data', (chunk) => {
      received += chunk;
      const seen = received.split('HTTP/1.1 ').length - 1;
      if (seen < responses) return;
      if (writes.length === 0) client.end();
      else client.write(writes.shift());
    });
    client.write(writes.shift());
  });
  await new Promise((resolve) => server.close(resolve));
  return { executed, output };
}

test('callbacks stay separate unless the headers callback opts in', () => {
  assert.deepStrictEqual(parse(get, 0), [['headers', true], ['complete']]);
  assert.deepStrictEqual(parse(post, 0),
                         [['headers', false], ['body', 'body'], ['complete']]);
});

test('kMessageCompleted suppresses kOnMessageComplete', () => {
  assert.deepStrictEqual(parse(get + get, kMessageCompleted),
                         [['headers', true], ['headers', true]]);
});

test('kMessageCompleted is ignored for a request with a body', () => {
  assert.deepStrictEqual(parse(post, kMessageCompleted),
                         [['headers', false], ['body', 'body'], ['complete']]);
});

test('kBodyWithMessageComplete passes the body to kOnMessageComplete', () => {
  assert.deepStrictEqual(parse(post, kBodyWithMessageComplete),
                         [['headers', false], ['complete', 'body']]);
});

test('trailers are delivered between the body and the end of message', () => {
  const chunked = 'POST / HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked' +
                  '\r\n\r\n4\r\nbody\r\n0\r\nX-T: 1\r\n\r\n';
  assert.deepStrictEqual(parse(chunked, kBodyWithMessageComplete),
                         [['headers', false], ['body', 'body'], ['complete']]);
});

test('a request without a body needs no kOnExecute call', async () => {
  const { executed, output } = await exchange([get], 1, common.mustCall(
    (req, res) => {
      assert.strictEqual(req.complete, false);
      req.on('end', common.mustCall(() => {
        assert.strictEqual(req.complete, true);
        res.end('ok');
      }));
      req.resume();
    }));
  assert.match(output, /^HTTP\/1\.1 200 OK\r\n/);
  assert.deepStrictEqual(executed, []);
});

test('a request with a body in one read needs no kOnExecute call', async () => {
  const { executed } = await exchange([post], 1, common.mustCall(
    async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      assert.strictEqual(body, 'body');
      res.end('ok');
    }));
  assert.deepStrictEqual(executed, []);
});

test('pipelined requests are dispatched in order', async () => {
  const urls = [];
  const { executed } = await exchange(
    [get.replace('/', '/1') + post.replace('/', '/2') + get.replace('/', '/3')],
    3,
    common.mustCall((req, res) => {
      urls.push(req.url);
      req.resume();
      res.end();
    }, 3));
  assert.deepStrictEqual(urls, ['/1', '/2', '/3']);
  assert.deepStrictEqual(executed, []);
});

test('a parse error behind a request still reaches kOnExecute', async () => {
  const { executed, output } = await exchange([get, 'BAD\r\n\r\n'], 1,
                                              common.mustCall((req, res) => {
                                                res.end('ok');
                                              }));
  assert.strictEqual(executed.length, 1);
  assert.ok(executed[0] instanceof Error);
  assert.match(output, /HTTP\/1\.1 400 Bad Request\r\n/);
});

test('a parse error in the same read still reaches kOnExecute', async () => {
  const { executed } = await exchange([get + 'BAD\r\n\r\n'], 1,
                                      common.mustCall((req, res) => {
                                        res.end('ok');
                                      }));
  assert.strictEqual(executed.length, 1);
  assert.ok(executed[0] instanceof Error);
});

test('pausing under backpressure still reaches kOnExecute', async () => {
  const count = 20;
  const { executed } = await exchange([get.repeat(count)], count,
                                      common.mustCall((req, res) => {
                                        res.end('x'.repeat(16 * 1024));
                                      }, count));
  assert.ok(executed.length > 0);
});
