/** Shared by the templates' own tests (templates/<id>/test/test.js). */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const run = (cmd, args, options = {}) =>
  execFileSync(cmd, args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, ...options }).trim();
const docker = (...args) => run('docker', args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** False when Docker is not running, so a test can skip on a laptop. CI must always have it. */
function dockerReady(what) {
  if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0) return true;
  if (process.env.CI && process.platform === 'linux') throw new Error('Docker is required in CI');
  console.log(`SKIPPED ${what}: Docker is not running`);
  return false;
}

/**
 * Waits until Docker reports the container as healthy. After its start period a container is checked only
 * every 30 seconds, so a slow computer may need the second of those checks.
 */
async function waitHealthy(name) {
  const deadline = Date.now() + 100_000;
  let health = '';
  while (health !== 'healthy' && health !== 'unhealthy' && Date.now() < deadline) {
    await sleep(500);
    health = docker('inspect', '-f', '{{.State.Health.Status}}', name);
  }
  if (health !== 'healthy') {
    const checks = docker('inspect', '-f', '{{json .State.Health.Log}}', name);
    throw new Error(`${name} is ${health}\nlogs: ${docker('logs', name)}\nchecks: ${checks}`);
  }
}

/** Print a failed command's own output, not just its exit code. */
function fail(err) {
  console.error(err.stderr ? `${err.stdout || ''}${err.stderr}\n${err.stack}` : err);
  process.exitCode = 1;
}

/** Two templates may install the same file. The copies must stay identical, or adding both would conflict. */
function assertSameFile(installed, templateFile) {
  const other = path.resolve(__dirname, '..', 'templates', templateFile);
  assert(fs.readFileSync(installed).equals(fs.readFileSync(other)), `${installed} must match templates/${templateFile}`);
}

/** Every action is pinned to a commit with its version in a comment, and actionlint accepts the workflow. */
function checkWorkflow(file) {
  const text = fs.readFileSync(file, 'utf8');
  for (const [line, ref] of text.matchAll(/uses: (\S+).*/g)) {
    assert.match(line, /@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${ref} must be pinned to a commit, with its version in a comment`);
  }
  console.log('pins ok');
  if (dockerReady('actionlint')) {
    const lint = spawnSync('docker', ['run', '--rm', '-i', 'rhysd/actionlint:1.7.12', '-'], { input: text, encoding: 'utf8' });
    assert.strictEqual(lint.status, 0, lint.stdout + lint.stderr);
    console.log('actionlint ok');
  }
}

/**
 * Checks .gitignore, .gitattributes, .editorconfig and .dockerignore with real git and docker commands.
 * `ignored` files must stay out of git and out of images. `kept` files must be in both, except `notInImage`.
 */
function checkRepoFiles({ ignored, kept, notInImage = [] }) {
  const git = (...args) => run('git', args);
  for (const f of [...ignored, ...kept]) write(f, 'x\n');
  write('src/windows.txt', 'a\r\nb\r\n');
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
  assert.match(git('ls-files', '--eol', 'src/windows.txt'), /^i\/lf .*eol=lf/);
  fs.rmSync('src/windows.txt');
  fs.rmSync('run.cmd');
  git('checkout-index', '-f', 'src/windows.txt', 'run.cmd');
  assert.strictEqual(fs.readFileSync('src/windows.txt', 'utf8'), 'a\nb\n');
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
  if (!dockerReady('dockerignore')) return;
  write('Dockerfile', 'FROM scratch\nCOPY . /\n');
  run('docker', ['build', '-q', '--output', 'type=local,dest=../image', '.'], { env: { ...process.env, DOCKER_BUILDKIT: '1' } });
  const has = (f) => fs.existsSync(path.join('../image', f));
  for (const f of [...ignored, ...notInImage, '.git/HEAD', '.github/pull_request_template.md', 'Dockerfile', '.dockerignore']) {
    assert(!has(f), `the image should not contain ${f}`);
  }
  for (const f of kept.filter((k) => !notInImage.includes(k))) assert(has(f), `the image should contain ${f}`);
  console.log('dockerignore ok');
}

/** The code blocks under each ### heading of a recipe page, so the test runs exactly what is published. */
function readRecipes(id, lang) {
  const text = fs.readFileSync(path.resolve(__dirname, '..', 'templates', id, 'README.md'), 'utf8').replace(/\r\n/g, '\n');
  const recipes = {};
  for (const section of text.split(/^### /m).slice(1)) {
    const blocks = [...section.matchAll(new RegExp(`^\`\`\`${lang}\\n([\\s\\S]*?)^\`\`\``, 'gm'))].map((m) => m[1].trim());
    recipes[section.split('\n')[0].trim()] = blocks;
  }
  return recipes;
}

/** Every published recipe has a test, and every test has a recipe. */
function assertAllTested(recipes, tests) {
  assert.deepStrictEqual(Object.keys(tests).sort(), Object.keys(recipes).sort(), 'recipes and tests must match one to one');
}

module.exports = { run, docker, sleep, write, dockerReady, waitHealthy, fail, assertSameFile, checkWorkflow, checkRepoFiles, readRecipes, assertAllTested };
