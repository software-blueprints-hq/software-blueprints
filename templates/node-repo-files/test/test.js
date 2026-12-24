// Runs inside a project the CLI has just installed this template into.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const ignored = [
  'node_modules/a/index.js', 'packages/api/node_modules/a/index.js', 'dist/app.js', 'build/app.js',
  'coverage/index.html', '.env', '.env.local', 'packages/api/.env', 'npm-debug.log', '.idea/x.xml', '.vscode/launch.json',
];
const kept = ['src/index.js', 'src/build/plan.js', '.env.example', 'packages/api/.env.example', '.vscode/settings.json', 'package-lock.json'];
for (const f of [...ignored, ...kept]) write(f, 'x\n');
write('src/windows.js', 'a\r\nb\r\n');
write('run.cmd', 'echo hi\r\n');

// .gitignore: what `git add .` would really pick up
git('init', '-q');
git('config', 'core.autocrlf', 'false');
git('add', '.');
const tracked = git('ls-files').split('\n');
for (const f of ignored) assert(!tracked.includes(f), `git should ignore ${f}`);
for (const f of kept) assert(tracked.includes(f), `git should keep ${f}`);
console.log('gitignore ok');

// .gitattributes: CRLF is stored as LF, and command files are checked out with CRLF
const eol = (f) => git('ls-files', '--eol', f);
assert.match(eol('src/windows.js'), /^i\/lf .*eol=lf/);
fs.rmSync('src/windows.js');
fs.rmSync('run.cmd');
git('checkout-index', '-f', 'src/windows.js', 'run.cmd');
assert.strictEqual(fs.readFileSync('src/windows.js', 'utf8'), 'a\nb\n');
assert.strictEqual(fs.readFileSync('run.cmd', 'utf8'), 'echo hi\r\n');
console.log('gitattributes ok');

// .editorconfig agrees with .gitattributes, and the installed files follow both
assert.match(fs.readFileSync('.editorconfig', 'utf8'), /^\[\*\]\n[\s\S]*?end_of_line = lf\n/m);
for (const f of ['.gitignore', '.dockerignore', '.gitattributes', '.editorconfig', '.github/pull_request_template.md']) {
  const text = fs.readFileSync(f, 'utf8');
  assert(!text.includes('\r') && text.endsWith('\n') && !text.endsWith('\n\n'), `${f} must use LF and end with one newline`);
}
console.log('editorconfig ok');

// .dockerignore: build an image from nothing and look at what was copied into it. No image is pulled.
if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) {
  if (process.env.CI && process.platform === 'linux') throw new Error('Docker is required in CI');
  console.log('SKIPPED dockerignore: Docker is not running');
} else {
  write('Dockerfile', 'FROM scratch\nCOPY . /\n');
  execFileSync('docker', ['build', '-q', '--output', 'type=local,dest=../image', '.'],
    { stdio: 'pipe', env: { ...process.env, DOCKER_BUILDKIT: '1' } });
  const has = (f) => fs.existsSync(path.join('../image', f));
  for (const f of [...ignored, '.git/HEAD', '.github/pull_request_template.md', 'Dockerfile', '.dockerignore']) {
    assert(!has(f), `the image should not contain ${f}`);
  }
  for (const f of ['src/index.js', 'src/build/plan.js', '.env.example', 'packages/api/.env.example', 'package-lock.json']) {
    assert(has(f), `the image should contain ${f}`);
  }
  console.log('dockerignore ok');
}
