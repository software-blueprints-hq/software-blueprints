// Runs inside a project the CLI has just installed this template into.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { docker, dockerReady, fail, write } = require('../../../scripts/template-helpers');

const CONFIG = '.pre-commit-config.yaml';
const config = fs.readFileSync(CONFIG, 'utf8');
const readme = fs.readFileSync(path.resolve(__dirname, '..', 'README.md'), 'utf8').replace(/\r\n/g, '\n');
const extra = [...readme.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]); // the Ruff and "local" examples
assert.strictEqual(extra.length, 2);
for (const [line] of (config + extra.join('')).matchAll(/^ +rev: .*$/gm)) {
  assert.match(line, /rev: [0-9a-f]{40} # frozen: v\d+\.\d+\.\d+$/, 'every tool must be pinned to a commit');
}
console.log('pins ok');
if (!dockerReady('commits')) process.exit(0);

const name = `sb-git-hooks-${process.pid}`;
const sh = (command) => {
  const { status, stdout, stderr } = spawnSync('docker', ['exec', '-w', '/work', name, 'sh', '-c', command], { encoding: 'utf8' });
  return { status, output: stdout + stderr };
};
const ok = (command) => {
  const { status, output } = sh(command);
  assert.strictEqual(status, 0, `${command}\n${output}`);
  return output;
};
function put(file, text) {
  write(file, text);
  docker('cp', file, `${name}:/work/${file}`);
}
const commit = (file, text) => {
  put(file, text);
  return sh(`git add . && git commit -qm "${file}"`);
};
/** Git must refuse the commit, with `message`. */
function refused(file, text, message) {
  const { status, output } = commit(file, text);
  assert.notStrictEqual(status, 0, `the commit of ${file} must be refused`);
  assert.match(output, message);
  ok(`git reset -q --hard && git clean -fdq`);
}
// Built here, so that this file does not look like it holds a secret itself
const secret = `ghp_${'q7Rz2LmX9vKc4TnB8wYs1PdF6hJg3AeU5oVi'}`;

try {
  docker('run', '-d', '--init', '--name', name, '-w', '/work', 'python:3.14.11-slim-trixie', 'sleep', '1800');
  ok('apt-get -qq update && apt-get -qq install -y git >/dev/null 2>&1 && pip install -q --root-user-action=ignore pre-commit==4.7.0');
  ok('git init -q -b main && git config user.name t && git config user.email t@example.com');
  docker('cp', CONFIG, `${name}:/work/${CONFIG}`);
  ok('pre-commit install');
  const first = commit('good.txt', 'fine\n');
  assert.strictEqual(first.status, 0, first.output);
  console.log('good commit ok');

  refused('config.txt', `token = "${secret}"\n`, /Detect hardcoded secrets\.+Failed/);
  refused('conflict.txt', '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> other\n', /merge conflict.*Failed/);
  refused('big.txt', 'x\n'.repeat(600 * 1024), /large files.*Failed/);
  refused('bad.yaml', 'a: [1\n', /check yaml.*Failed/i);
  console.log('bad commits refused ok');

  // A fixer stops the first commit, and the fixed file goes through.
  assert.notStrictEqual(commit('space.txt', 'a  \n\n\n').status, 0);
  ok('git add . && git commit -qm fixed');
  assert.strictEqual(ok('cat space.txt'), 'a\n');
  const allowed = commit('allowed.txt', `token = "${secret}" # gitleaks:allow\n`);
  assert.strictEqual(allowed.status, 0, allowed.output);
  console.log('fixes ok');

  // The examples on the page. A stand-in for npm is enough to show that the command runs.
  put(CONFIG, config + extra.join(''));
  ok('printf "#!/bin/sh\\necho lint ran; test ! -e fail\\n" > /usr/local/bin/npm && chmod +x /usr/local/bin/npm');
  ok(`git add . && git commit -qm config`);
  refused('app.py', 'import os\nx = undefined_name\n', /ruff.*Failed/);
  refused('fail', 'x\n', /lint\.+Failed/);
  console.log('examples ok');
} catch (err) {
  fail(err);
} finally {
  spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
}
