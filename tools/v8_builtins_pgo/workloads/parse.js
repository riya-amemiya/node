'use strict';

const { readFileSync, readdirSync } = require('fs');
const { join } = require('path');

const root = join(__dirname, '..', '..', '..');
const acorn = require(join(root, 'deps', 'acorn', 'acorn', 'dist', 'acorn.js'));
const walk = require(join(root, 'deps', 'acorn', 'acorn-walk', 'dist', 'walk.js'));

const sources = ['lib', join('deps', 'npm', 'lib'), join('deps', 'undici', 'src', 'lib')]
  .flatMap((dir) => readdirSync(join(root, dir), { recursive: true })
    .filter((name) => name.endsWith('.js'))
    .map((name) => readFileSync(join(root, dir, name), 'utf8')));

for (let i = 0; i < 3; i++) {
  const identifiers = new Map();
  for (const source of sources) {
    const comments = [];
    const ast = acorn.parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowReturnOutsideFunction: true,
      allowHashBang: true,
      locations: true,
      onComment: comments,
    });
    walk.full(ast, (node) => {
      if (node.type === 'Identifier') {
        identifiers.set(node.name, (identifiers.get(node.name) ?? 0) + 1);
      }
    });
    JSON.parse(JSON.stringify(ast, (key, value) => (typeof value === 'bigint' ? `${value}` : value)));
  }
  [...identifiers].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
}
