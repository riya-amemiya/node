'use strict';

const http = require('http');
const { once } = require('events');

const users = Array.from({ length: 50 }, (_, id) => ({
  id,
  name: `user ${id}`,
  email: `user${id}@example.com`,
  tags: ['a', 'b', 'c'],
  active: id % 3 === 0,
}));

const routes = [
  [/^\/$/, (req, res) => res.end('Hello, World!')],
  [/^\/users$/, (req, res, url) => {
    const active = url.searchParams.get('active') === 'true';
    sendJSON(res, 200, users.filter((user) => user.active === active));
  }],
  [/^\/users\/(\d+)$/, (req, res, url, [, id]) => sendJSON(res, 200, users[id])],
  [/^\/echo$/, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    sendJSON(res, 201, JSON.parse(Buffer.concat(chunks).toString()));
  }],
];

function sendJSON(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  for (const [pattern, handler] of routes) {
    const match = pattern.exec(url.pathname);
    if (match !== null) {
      return handler(req, res, url, match);
    }
  }
  sendJSON(res, 404, { error: 'Not Found' });
});

function request(agent, port, method, path, body) {
  return new Promise((resolve, reject) => {
    http.request({
      agent,
      port,
      method,
      path,
      headers: {
        'Accept': 'application/json',
        'Accept-Encoding': 'gzip, deflate, br',
        'Accept-Language': 'en-US,en;q=0.9',
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
        'Cookie': 'session=0123456789abcdef; theme=dark',
      },
    }, (res) => {
      res.setEncoding('utf8');
      let data = '';
      res.on('data', (chunk) => data += chunk);
      res.on('end', () => resolve(data));
      res.on('error', reject);
    }).on('error', reject).end(body);
  });
}

async function client(agent, port, requests) {
  for (let i = 0; i < requests; i++) {
    await request(agent, port, 'GET', '/');
    await request(agent, port, 'GET', `/users/${i % users.length}`);
    JSON.parse(await request(agent, port, 'GET', `/users?active=${i % 2 === 0}`));
    await request(agent, port, 'POST', '/echo', JSON.stringify(users[i % users.length]));
  }
}

async function main() {
  server.listen(0);
  await once(server, 'listening');
  const { port } = server.address();
  const agent = new http.Agent({ keepAlive: true });
  await Promise.all(Array.from({ length: 20 }, () => client(agent, port, 500)));
  for (let i = 0; i < 2000; i++) {
    const response = await fetch(`http://localhost:${port}/users/${i % users.length}`);
    await response.json();
  }
  agent.destroy();
  server.close();
  server.closeAllConnections();
}

main();
