'use strict';

// This tests that persisted module resolutions are reused, and that they are
// not when something they depend on has changed.

const common = require('../common');

if (common.isWindows) {
  common.skip('module resolutions are not persisted on Windows');
}

const { spawnSyncAndAssert } = require('../common/compile-cache');
const fs = require('fs');
const path = require('path');
const { setTimeout } = require('timers/promises');
const tmpdir = require('../common/tmpdir');

tmpdir.refresh();

const cjs = (value) => `module.exports = ${JSON.stringify(value)};`;
const esm = (value) => `export default ${JSON.stringify(value)};`;
const requireEntry = (specifier) => `console.log(require('${specifier}'));`;
const importEntry = (specifier) => `import value from '${specifier}'; console.log(value);`;
const write = (name, content) => (dir) => {
  const filename = path.join(dir, name);
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, content);
};

const scenarios = {
  'a file that takes precedence is added': {
    'files': { 'entry.js': requireEntry('./lib'), 'lib/index.js': cjs('index') },
    'before': 'index',
    'change': write('lib.js', cjs('file')),
    'after': 'file',
  },
  'a closer package is added': {
    'files': {
      'entry.js': 'require("./src/a.js");',
      'src/a.js': requireEntry('pkg'),
      'node_modules/pkg/index.js': cjs('far'),
    },
    'before': 'far',
    'change': write('src/node_modules/pkg/index.js', cjs('near')),
    'after': 'near',
  },
  'main is edited in place': {
    'files': {
      'entry.js': requireEntry('pkg'),
      'node_modules/pkg/package.json': '{"main":"a.js"}',
      'node_modules/pkg/a.js': cjs('a'),
      'node_modules/pkg/b.js': cjs('b'),
    },
    'before': 'a',
    'change': write('node_modules/pkg/package.json', '{"main":"b.js"}'),
    'after': 'b',
  },
  'a symlink is replaced': {
    'files': {
      'entry.js': requireEntry('pkg'),
      'store/a/index.js': cjs('a'),
      'store/b/index.js': cjs('b'),
    },
    'links': { 'node_modules/pkg': '../store/a' },
    'before': 'a',
    'change'(dir) {
      fs.unlinkSync(path.join(dir, 'node_modules/pkg'));
      fs.symlinkSync('../store/b', path.join(dir, 'node_modules/pkg'));
    },
    'after': 'b',
  },
  'the file is removed': {
    'files': { 'entry.js': requireEntry('./lib'), 'lib.js': cjs('file'), 'lib/index.js': cjs('index') },
    'before': 'file',
    'change': (dir) => fs.unlinkSync(path.join(dir, 'lib.js')),
    'after': 'index',
  },
  'exports is edited in place': {
    'files': {
      'entry.mjs': importEntry('pkg'),
      'node_modules/pkg/package.json': '{"type":"module","exports":"./a.js"}',
      'node_modules/pkg/a.js': esm('a'),
      'node_modules/pkg/b.js': esm('b'),
    },
    'before': 'a',
    'change': write('node_modules/pkg/package.json', '{"type":"module","exports":"./b.js"}'),
    'after': 'b',
  },
  'imports is edited in place': {
    'files': {
      'entry.mjs': importEntry('#dep'),
      'package.json': '{"imports":{"#dep":"./a.mjs"}}',
      'a.mjs': esm('a'),
      'b.mjs': esm('b'),
    },
    'before': 'a',
    'change': write('package.json', '{"imports":{"#dep":"./b.mjs"}}'),
    'after': 'b',
  },
  'a closer package is added for an import': {
    'files': {
      'entry.mjs': 'import "./src/a.mjs";',
      'src/a.mjs': importEntry('pkg'),
      'node_modules/pkg/package.json': '{"main":"index.js"}',
      'node_modules/pkg/index.js': cjs('far'),
    },
    'before': 'far',
    'change'(dir) {
      write('src/node_modules/pkg/package.json', '{"main":"index.js"}')(dir);
      write('src/node_modules/pkg/index.js', cjs('near'))(dir);
    },
    'after': 'near',
  },
  'a file that takes precedence over main is added': {
    'files': {
      'entry.mjs': importEntry('pkg'),
      'node_modules/pkg/package.json': '{"main":"lib"}',
      'node_modules/pkg/lib/index.js': cjs('index'),
    },
    'before': 'index',
    'change': write('node_modules/pkg/lib.js', cjs('file')),
    'after': 'file',
  },
  'a symlink is replaced for an import': {
    'files': {
      'entry.mjs': importEntry('./link.mjs'),
      'a/index.mjs': esm('a'),
      'b/index.mjs': esm('b'),
    },
    'links': { 'link.mjs': 'a/index.mjs' },
    'before': 'a',
    'change'(dir) {
      fs.unlinkSync(path.join(dir, 'link.mjs'));
      fs.symlinkSync('b/index.mjs', path.join(dir, 'link.mjs'));
    },
    'after': 'b',
  },
  'nothing changes between runs that change files themselves': {
    'files': {
      'entry.js': `
        const fs = require('fs');
        const path = require('path');
        fs.rmSync(path.join(__dirname, 'lib.js'), { force: true });
        const first = require('./src/a.js');
        fs.writeFileSync(path.join(__dirname, 'lib.js'), '');
        console.log(first, require('./test/b.js'));
      `,
      'src/a.js': 'module.exports = require("path").basename(require.resolve("../lib"));',
      'test/b.js': 'module.exports = require("path").basename(require.resolve("../lib"));',
      'lib/index.js': '',
    },
    'changesItself': true,
    'before': 'index.js lib.js',
    'change'() {},
    'after': 'index.js lib.js',
  },
};

const reads = /reading resolutions from .* success/;
const writes = /writing \d+ resolutions to .* success/;

function run(dir, expected, checkDebugOutput = () => true) {
  const [entry] = fs.readdirSync(dir).filter((name) => name.startsWith('entry.'));
  spawnSyncAndAssert(process.execPath, [path.join(dir, entry)], {
    env: {
      ...process.env,
      NODE_COMPILE_CACHE: tmpdir.resolve('cache'),
      NODE_DEBUG_NATIVE: 'COMPILE_CACHE',
    },
  }, { stdout: expected, stderr: checkDebugOutput, trim: true });
}

(async () => {
  const dirs = Object.entries(scenarios).map(([name, scenario], index) => {
    const dir = tmpdir.resolve(`app-${index}`);
    for (const [filename, content] of Object.entries(scenario.files)) {
      write(filename, content)(dir);
    }
    for (const [filename, target] of Object.entries(scenario.links ?? {})) {
      fs.mkdirSync(path.dirname(path.join(dir, filename)), { recursive: true });
      fs.symlinkSync(target, path.join(dir, filename));
    }
    return { name, scenario, dir };
  });

  await setTimeout(2500);

  for (const { name, scenario, dir } of dirs) {
    console.log(name);
    run(dir, scenario.before, (output) => writes.test(output));
    run(dir, scenario.before, (output) =>
      reads.test(output) && (scenario.changesItself || !writes.test(output)));
    scenario.change(dir);
    run(dir, scenario.after);
    run(dir, scenario.after);
  }
})().then(common.mustCall());
