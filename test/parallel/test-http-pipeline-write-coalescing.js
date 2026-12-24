'use strict';
const common = require('../common');
const assert = require('assert');
const http = require('http');
const net = require('net');

const count = 5;
const finished = [];
const written = [];
let writes = 0;

const server = http.createServer(common.mustCall((req, res) => {
  if (req.url === '/0') {
    const handle = req.socket._handle;
    for (const name of ['writeHeadAndBody', 'writev', 'writeUtf8String', 'writeLatin1String']) {
      const original = handle[name];
      handle[name] = function(...args) {
        writes++;
        return Reflect.apply(original, this, args);
      };
    }
  }
  res.sendDate = false;
  res.on('finish', common.mustCall(() => finished.push(req.url)));
  if (req.url === '/2') {
    res.setHeader('Content-Length', 2);
    res.write(req.url, common.mustSucceed(() => written.push(req.url)));
    res.end();
  } else {
    res.end(req.url, common.mustSucceed());
  }
}, count));

server.listen(0, common.mustCall(() => {
  const client = net.connect(server.address().port);
  let received = '';
  client.setEncoding('latin1');
  client.on('data', (chunk) => received += chunk);
  client.on('end', common.mustCall(() => {
    const urls = Array.from({ length: count }, (_, i) => `/${i}`);
    assert.deepStrictEqual(received.match(/\r\n\r\n\/\d/g), urls.map((url) => `\r\n\r\n${url}`));
    assert.deepStrictEqual(finished, urls);
    assert.deepStrictEqual(written, ['/2']);
    assert.strictEqual(writes, 2);
    server.close();
  }));

  let requests = '';
  for (let i = 0; i < count; i++) {
    requests += `GET /${i} HTTP/1.1\r\nHost: a\r\n` +
      (i === count - 1 ? 'Connection: close\r\n' : '') + '\r\n';
  }
  client.write(requests);
}));
