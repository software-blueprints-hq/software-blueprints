// Runs inside a project the CLI has just installed this template into.
const assert = require('assert');
const fs = require('fs');
const { execSync, spawnSync } = require('child_process');
const yaml = require('js-yaml');

const text = fs.readFileSync('.github/workflows/ci.yml', 'utf8');
const { steps } = yaml.load(text).jobs.test;

for (const [line, ref] of text.matchAll(/uses: (\S+).*/g)) {
  assert.match(line, /@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${ref} must be pinned to a commit, with its version in a comment`);
}
console.log('pins ok');

// Run the workflow's own commands, in order, and stop at the first failure as GitHub does.
const commands = steps.filter((s) => s.run).map((s) => s.run);
// The lockfile does not record scripts, so one serves every case.
fs.writeFileSync('package.json', JSON.stringify({ name: 'sample', version: '1.0.0', private: true }));
execSync('npm install --package-lock-only --no-audit --no-fund', { stdio: 'pipe' });
function firstFailure(scripts) {
  fs.writeFileSync('package.json', JSON.stringify({ name: 'sample', version: '1.0.0', private: true, scripts }));
  return commands.find((c) => spawnSync(c, { shell: true, stdio: 'ignore' }).status !== 0);
}
const pass = 'node -e 0';
const fail = 'node -e process.exit(1)';
assert.strictEqual(firstFailure({ lint: pass, build: pass, test: pass }), undefined);
assert.strictEqual(firstFailure({ test: pass }), undefined, 'lint and build are optional');
assert.strictEqual(firstFailure({ lint: fail, build: pass, test: pass }), 'npm run lint --if-present');
assert.strictEqual(firstFailure({ lint: pass, build: fail, test: pass }), 'npm run build --if-present');
assert.strictEqual(firstFailure({ lint: pass, build: pass, test: fail }), 'npm test');
assert.strictEqual(firstFailure({}), 'npm test', 'a missing test script must fail');
console.log('commands ok');

const { updates } = yaml.load(fs.readFileSync('.github/dependabot.yml', 'utf8'));
assert.deepStrictEqual(updates.map((u) => u['package-ecosystem']), ['github-actions', 'npm']);
console.log('dependabot ok');

if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) {
  if (process.env.CI && process.platform === 'linux') throw new Error('Docker is required in CI');
  console.log('SKIPPED actionlint: Docker is not running');
} else {
  const lint = spawnSync('docker', ['run', '--rm', '-i', 'rhysd/actionlint:1.7.12', '-'], { input: text, encoding: 'utf8' });
  assert.strictEqual(lint.status, 0, lint.stdout + lint.stderr);
  console.log('actionlint ok');
}
