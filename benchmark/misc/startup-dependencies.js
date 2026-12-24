'use strict';

const common = require('../common.js');
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const tmpdir = require('../../test/common/tmpdir');

const FILES_PER_PACKAGE = 5;
const FUNCTIONS_PER_FILE = 20;
const SETTLE_TIME = 2500;

const bench = common.createBenchmark(main, {
  type: ['cjs', 'esm'],
  packages: [20, 200],
  n: [30],
});

function createFunctions(file) {
  let source = '';
  for (let i = 0; i < FUNCTIONS_PER_FILE; i++) {
    source += `function f${i}(a, b) { return [a, b, ${file * i}].map((x) => x + ${i}).join(); }\n`;
  }
  return source;
}

function createApp(dir, type, packages) {
  const isESM = type === 'esm';
  const extension = isESM ? '.js' : '';
  const load = (specifier) => (isESM ? `import '${specifier}';\n` : `require('${specifier}');\n`);
  let entry = '';
  for (let i = 0; i < packages; i++) {
    const packageDir = path.join(dir, 'node_modules', `package-${i}`);
    fs.mkdirSync(path.join(packageDir, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({
      name: `package-${i}`,
      version: '1.0.0',
      type: isESM ? 'module' : 'commonjs',
      ...(isESM ? { exports: './index.js' } : { main: 'index' }),
    }));
    let index = i + 1 < packages ? load(`package-${i + 1}`) : '';
    for (let j = 0; j < FILES_PER_PACKAGE; j++) {
      index += load(`./lib/file-${j}${extension}`);
      fs.writeFileSync(path.join(packageDir, 'lib', `file-${j}.js`), createFunctions(j));
    }
    fs.writeFileSync(path.join(packageDir, 'index.js'), index);
    entry += load(`package-${i}`);
  }
  const entryPath = path.join(dir, isESM ? 'entry.mjs' : 'entry.js');
  fs.writeFileSync(entryPath, entry);
  return entryPath;
}

function run(entry) {
  const child = spawnSync(process.execPath, [entry], { encoding: 'utf8' });
  if (child.status !== 0) {
    throw new Error(`Child process stopped with exit code ${child.status}\n${child.stderr}`);
  }
}

function main({ type, packages, n }) {
  tmpdir.refresh();
  const entry = createApp(tmpdir.path, type, packages);
  setTimeout(() => {
    for (let i = 0; i < 3; i++) {
      run(entry);
    }
    bench.start();
    for (let i = 0; i < n; i++) {
      run(entry);
    }
    bench.end(n);
  }, SETTLE_TIME);
}
