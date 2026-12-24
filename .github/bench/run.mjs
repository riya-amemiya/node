import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    group: { type: 'string' },
    old: { type: 'string' },
    new: { type: 'string' },
    out: { type: 'string' },
  },
});

const suites = JSON.parse(readFileSync(new URL('./benchmarks.json', import.meta.url)));
const out = resolve(values.out);
mkdirSync(out, { recursive: true });

const pinned = values.group === 'http' && process.platform === 'linux' && availableParallelism() >= 4;

const sections = suites[values.group].map((suite, index) => {
  const name = `${values.group}-${index}`;
  const { status, stdout } = spawnSync(resolve(values.old), [
    'benchmark/compare.js',
    '--old', resolve(values.old),
    '--new', resolve(values.new),
    '--runs', `${suite.runs}`,
    '--no-progress',
    '--analyze',
    '--csv', `${out}/${name}.csv`,
    '--filter', suite.filter,
    ...(suite.exclude ? ['--exclude', suite.exclude] : []),
    ...(suite.set ?? []).flatMap((value) => ['--set', value]),
    ...(pinned ? ['--set', 'CPUSET=0-1'] : []),
    '--', suite.category,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 2 ** 28 });
  const table = stdout.split('\n\n')[0];
  console.log(`BENCH-RESULT ${values.group} exit=${status}\n${table}`);
  return { status, table };
});

const text = sections.map(({ table }) => table).join('\n');
writeFileSync(`${out}/${values.group}.txt`, `${text}\n`);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY,
                 `### ${process.env.PLATFORM} ${values.group}\n\n\`\`\`text\n${text}\n\`\`\`\n`);
}
if (sections.some(({ status }) => status !== 0)) {
  process.exitCode = 1;
}
