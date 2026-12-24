'use strict';

const { createHash } = require('crypto');
const { createReadStream } = require('fs');
const fs = require('fs/promises');
const { tmpdir } = require('os');
const { join, relative } = require('path');
const { createInterface } = require('readline');
const { Readable, Transform, Writable } = require('stream');
const { pipeline } = require('stream/promises');
const { createGunzip, createGzip } = require('zlib');

const root = join(__dirname, '..', '..', '..', 'lib');

async function* walk(dir) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walk(path);
    } else {
      yield path;
    }
  }
}

async function processFile(path, output) {
  const source = await fs.readFile(path);
  const hash = createHash('sha256').update(source).digest('hex');
  const file = join(output, `${hash}.gz`);
  await pipeline(Readable.from([source]), createGzip({ level: 1 }), async (compressed) => {
    const chunks = [];
    for await (const chunk of compressed) {
      chunks.push(chunk);
    }
    await fs.writeFile(file, Buffer.concat(chunks));
  });
  let lines = 0;
  for await (const line of createInterface({ input: createReadStream(path) })) {
    lines += line.trim().length > 0 ? 1 : 0;
  }
  let length = 0;
  await pipeline(
    createReadStream(file),
    createGunzip(),
    new Transform({
      transform(chunk, encoding, callback) {
        callback(null, chunk.toString('latin1').toUpperCase());
      },
    }),
    new Writable({
      write(chunk, encoding, callback) {
        length += chunk.length;
        callback();
      },
    }),
  );
  const stats = await fs.stat(path);
  return { path: relative(root, path), hash, lines, length, mtime: stats.mtime };
}

async function webStreams() {
  const { readable, writable } = new TransformStream();
  const written = new Response(
    readable.pipeThrough(new TextDecoderStream()).pipeThrough(new TextEncoderStream()),
  ).text();
  const writer = writable.getWriter();
  const chunk = new TextEncoder().encode('0123456789abcdef'.repeat(64));
  for (let i = 0; i < 5000; i++) {
    await writer.write(chunk);
  }
  await writer.close();
  await written;
}

async function main() {
  const output = await fs.mkdtemp(join(tmpdir(), 'node-builtins-pgo-io-'));
  try {
    for (let i = 0; i < 5; i++) {
      const files = [];
      for await (const path of walk(root)) {
        files.push(path);
      }
      const results = [];
      while (files.length > 0) {
        results.push(...await Promise.all(
          files.splice(0, 16).map((path) => processFile(path, output)),
        ));
      }
      JSON.stringify(results);
    }
    await webStreams();
  } finally {
    await fs.rm(output, { recursive: true, force: true });
  }
}

main();
