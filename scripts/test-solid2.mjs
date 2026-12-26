// The same tests on Solid 2: a copy of src and test beside an install of solid-js 2 (solid2). `npm run test:solid2 [file…]`
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const home = join(root, 'solid2');
const work = join(home, 'work');
const run = (command, args, cwd) => spawnSync(command, args, { cwd, stdio: 'inherit' }).status ?? 1;

if (!existsSync(join(home, 'node_modules/solid-js')) && run('npm', ['ci'], home)) process.exit(1);
rmSync(work, { recursive: true, force: true });
cpSync(join(root, 'src'), join(work, 'src'), { recursive: true });
cpSync(join(root, 'test'), join(work, 'test'), { recursive: true });
for (const file of ['package.json', 'tsconfig.json', 'README.md', 'verify.ts']) cpSync(join(root, file), join(work, file));

// The commands of `npm test`, so a new test file runs on both.
const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const named = [...scripts.test.matchAll(/test:[\w-]+/g)].map(([name]) => scripts[name]).filter(line => line.startsWith('bun '));
const wanted = process.argv.slice(2);
const failed = [];
for (const line of named.filter(line => !wanted.length || wanted.some(part => line.includes(part)))) {
  console.log(`\n[solid 2] ${line}`);
  if (run('bun', line.split(' ').slice(1), work)) failed.push(line);
}
rmSync(work, { recursive: true, force: true });
console.log(failed.length ? `\n[solid 2] failed: ${failed.length}\n${failed.join('\n')}` : `\n[solid 2] ${named.length} test commands passed`);
process.exit(failed.length ? 1 : 0);
