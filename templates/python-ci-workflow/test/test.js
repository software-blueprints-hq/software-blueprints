// Runs inside a project the CLI has just installed this template into.
const assert = require('assert');
const fs = require('fs');
const { spawnSync } = require('child_process');
const yaml = require('js-yaml');
const { checkWorkflow, docker, dockerReady, fail, write } = require('../../../scripts/template-helpers');

const workflow = '.github/workflows/ci.yml';
checkWorkflow(workflow);
const { updates } = yaml.load(fs.readFileSync('.github/dependabot.yml', 'utf8'));
assert.deepStrictEqual(updates.map((u) => u['package-ecosystem']), ['github-actions', 'uv']);
console.log('dependabot ok');
if (!dockerReady('commands')) process.exit(0);

// Run the workflow's own commands, in order, and stop at the first failure as GitHub does.
const commands = yaml.load(fs.readFileSync(workflow, 'utf8')).jobs.test.steps.filter((s) => s.run).map((s) => s.run);
const name = `sb-python-ci-${process.pid}`;
const passing = {
  'pyproject.toml': '[project]\nname = "sample"\nversion = "1.0.0"\nrequires-python = ">=3.14"\n\n[dependency-groups]\ndev = ["pytest", "ruff"]\n',
  'test_sample.py': 'def test_sum():\n    assert 1 + 1 == 2\n',
};
function firstFailure(label, changes = {}) {
  for (const [f, text] of Object.entries({ ...passing, ...changes })) write(`cases/${label}/${f}`, text);
  docker('cp', `cases/${label}`, `${name}:/work/${label}`);
  // Files copied from Windows arrive marked as executable, which Ruff reports (EXE002)
  docker('exec', name, 'find', `/work/${label}`, '-type', 'f', '-exec', 'chmod', '644', '{}', '+');
  docker('exec', name, 'cp', '-n', '/work/uv.lock', `/work/${label}/`);
  return commands.find((c) => {
    const { status, stdout } = spawnSync('docker', ['exec', '-w', `/work/${label}`, name, 'sh', '-c', c], { encoding: 'utf8' });
    if (status !== 0 && label === 'good') console.log(stdout);
    return status !== 0;
  });
}
try {
  docker('run', '-d', '--init', '--name', name, '-w', '/work', 'ghcr.io/astral-sh/uv:0.14.0-python3.14-trixie-slim', 'sleep', '600');
  write('pyproject.toml', passing['pyproject.toml']);
  docker('cp', 'pyproject.toml', `${name}:/work/pyproject.toml`);
  docker('exec', name, 'uv', 'lock', '-q');
  docker('exec', name, 'rm', 'pyproject.toml');

  assert.strictEqual(firstFailure('good'), undefined);
  assert.strictEqual(firstFailure('stale-lock', { 'pyproject.toml': passing['pyproject.toml'].replace('"ruff"', '"ruff", "iniconfig"') }), 'uv sync --locked');
  assert.strictEqual(firstFailure('lint', { 'app.py': 'import os\n' }), 'uv run ruff check .');
  assert.strictEqual(firstFailure('format', { 'app.py': "x = 'a'\n" }), 'uv run ruff format --check .');
  assert.strictEqual(firstFailure('test', { 'test_sample.py': 'def test_sum():\n    assert 1 + 1 == 3\n' }), 'uv run pytest');
  console.log('commands ok');
} catch (err) {
  fail(err);
} finally {
  spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
}
