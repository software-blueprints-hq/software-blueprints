// Runs inside a project the CLI has just installed this template into.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const yaml = require('js-yaml');
const { checkWorkflow, docker, dockerReady, fail, write } = require('../../../scripts/template-helpers');

const workflow = '.github/workflows/browser-tests.yml';
checkWorkflow(workflow);
if (!dockerReady('browser')) process.exit(0);

const commands = yaml.load(fs.readFileSync(workflow, 'utf8')).jobs.browser.steps.filter((s) => s.run).map((s) => s.run);
const readme = fs.readFileSync(path.resolve(__dirname, '..', 'README.md'), 'utf8').replace(/\r\n/g, '\n');
const signIn = readme.match(/```ts\n([\s\S]*?)```/)[1];
const version = readme.match(/@playwright\/test@\S+/)[0];

const name = `sb-playwright-${process.pid}`;
const sh = (command) => spawnSync('docker', ['exec', '-e', 'CI=true', '-w', '/work', name, 'sh', '-c', command], { encoding: 'utf8' });
const ok = (command) => {
  const { status, stdout, stderr } = sh(command);
  assert.strictEqual(status, 0, `${command}\n${stdout}${stderr}`);
  return stdout;
};
const put = (file, text) => {
  write(file, text);
  docker('cp', file, `${name}:/work/${file}`);
};
const page = (extra = '') => `<!doctype html><title>Sample</title><h1>Sample</h1>${extra}`;
const login = page(`<form onsubmit="event.preventDefault(); if (email.value && password.value === 'correct horse') setTimeout(() => document.body.append('Welcome, Ada'), 300)">
<label>Email <input id="email"></label><label>Password <input id="password" type="password"></label><button>Sign in</button></form>`);

write('package.json', JSON.stringify({ name: 'sample', version: '1.0.0', private: true, scripts: { start: 'node server.js' } }, null, 2));
write('server.js', `const fs = require('fs');
require('http').createServer((req, res) => {
  const file = { '/': 'home.html', '/login': 'login.html' }[req.url];
  res.writeHead(file ? 200 : 404, { 'content-type': 'text/html' }).end(file ? fs.readFileSync(file) : 'not found');
}).listen(3000);
`);
write('home.html', page());
write('login.html', login);
write('e2e/sign-in.e2e.ts', signIn);

try {
  docker('run', '-d', '--init', '--name', name, '-w', '/work', 'node:26.15.1-trixie-slim', 'sleep', '3600');
  docker('cp', '.', `${name}:/work`);
  ok(`npm install --package-lock-only --save-dev ${version}`);
  for (const command of commands) {
    const output = ok(command);
    if (command.includes('playwright test')) assert.match(output, /2 passed/);
  }
  console.log('workflow commands ok');

  const test = commands.at(-1);
  const fails = (reason) => {
    const { status, stdout, stderr } = sh(test);
    assert.notStrictEqual(status, 0);
    assert.match(stdout + stderr, reason);
  };
  put('home.html', page('<script>missing()</script>'));
  fails(/missing is not defined/);
  ok('test -s playwright-report/index.html && ls playwright-report/data/*.zip');
  put('home.html', '<title>Sample</title>');
  fails(/getByRole\('heading'/);
  put('home.html', page());
  put('login.html', login.replace('correct horse', 'other'));
  fails(/Welcome, Ada/);
  put('login.html', login);
  put('e2e/only.e2e.ts', "import { test } from '@playwright/test';\n\ntest.only('left behind', () => {});\n");
  fails(/test\.only/);
  console.log('mistakes caught ok');
} catch (err) {
  fail(err);
} finally {
  spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
}
