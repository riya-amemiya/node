'use strict';
const common = require('../common.js');
const http = require('http');

const bench = common.createBenchmark(main, {
  connections: [50],
  read: ['none', 'headers', 'rawHeaders'],
  duration: 5,
});

function main({ connections, read, duration }) {
  const server = http.createServer((req, res) => {
    if (read === 'headers' && req.headers.host === undefined) {
      throw new Error('Missing Host header');
    }
    if (read === 'rawHeaders' && req.rawHeaders.length === 0) {
      throw new Error('Missing headers');
    }
    res.end();
  });

  server.listen(0, () => {
    bench.http({
      path: '/',
      connections,
      headers: {
        'Connection': 'keep-alive',
        'Cache-Control': 'max-age=0',
        'sec-ch-ua': '"Chromium";v="140", "Not=A?Brand";v="24", "Google Chrome";v="140"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"macOS"',
        'Upgrade-Insecure-Requests': '1',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
                      '(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-User': '?1',
        'Sec-Fetch-Dest': 'document',
        'Referer': 'http://localhost/',
        'Accept-Encoding': 'gzip, deflate, br, zstd',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cookie': 'session=0123456789abcdef0123456789abcdef; theme=dark; locale=en-US',
      },
      duration,
      port: server.address().port,
    }, () => {
      server.close();
    });
  });
}
