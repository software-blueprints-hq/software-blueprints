// Runs inside a project the CLI has just installed this template into.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { docker, dockerReady, fail, write } = require('../../../scripts/template-helpers');

if (!dockerReady('setup')) process.exit(0);

const readme = fs.readFileSync(path.resolve(__dirname, '..', 'README.md'), 'utf8').replace(/\r\n/g, '\n');
const setup = readme.match(/```bash\n([\s\S]*?)```/)[1];
const name = `sb-typescript-config-${process.pid}`;
const sh = (command) => spawnSync('docker', ['exec', '-w', '/work', name, 'sh', '-c', command], { encoding: 'utf8' });
const ok = (command) => {
  const { status, stdout, stderr } = sh(command);
  assert.strictEqual(status, 0, `${command}\n${stdout}${stderr}`);
  return stdout;
};
/** Writes one broken file, and expects `command` to fail with `message`. */
const catches = (command, file, code, message) => {
  write(file, code);
  docker('cp', file, `${name}:/work/${file}`);
  const { status, stdout, stderr } = sh(command);
  assert.notStrictEqual(status, 0, `${command} must fail for ${file}`);
  assert.match(stdout + stderr, message);
  ok(`rm ${file}`);
};

write('package.json', `${JSON.stringify({ name: 'sample', version: '1.0.0', private: true }, null, 2)}\n`);
write('.gitignore', 'node_modules/\n/dist/\n');
write('src/add.ts', 'export const add = (a: number, b: number): number => a + b;\n');
write('src/server.ts', "import { add } from './add.ts';\n\nconsole.log(add(1, 2));\n");
write('src/add.test.ts', `import { expect, test } from 'vitest';
import { add } from './add.ts';

test('adds', () => {
  expect(add(1, 2)).toBe(3);
});
`);

try {
  docker('run', '-d', '--init', '--name', name, '-w', '/work', 'node:26.15.1-trixie-slim', 'sleep', '900');
  docker('cp', '.', `${name}:/work`);
  ok(`set -e\n${setup}`);
  console.log('setup ok');

  ok('npm run lint && npm test && npm run build');
  assert.strictEqual(ok('node src/server.ts').trim(), '3');
  assert.strictEqual(ok('node dist/server.js').trim(), '3');
  assert(!ok('ls dist').includes('test'), 'tests must not be built');
  console.log('good project ok');

  catches('npm run lint', 'src/a.ts', 'export const first = (list: number[]): number => list[0];\n', /src\/a\.ts.*TS2322/);
  catches('npm run lint', 'src/b.ts', 'const save = async () => Promise.resolve();\nexport const run = () => {\n  save();\n};\n', /no-floating-promises/);
  catches('npm run lint', 'src/c.ts', 'export const x = "a"\n', /src\/c\.ts[\s\S]*Code style issues/);
  catches('npm run lint', 'src/d.ts', 'export enum Color {\n  Red,\n}\n', /erasableSyntaxOnly/);
  catches('npm test', 'src/e.test.ts', "import { expect, test } from 'vitest';\n\ntest('wrong', () => {\n  expect(1).toBe(2);\n});\n", /1 failed/);
  console.log('mistakes caught ok');

  write('src/c.ts', 'export const x = "a"\n');
  docker('cp', 'src/c.ts', `${name}:/work/src/c.ts`);
  ok('npm run format && npm run lint');
  console.log('format ok');
} catch (err) {
  fail(err);
} finally {
  spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
}
