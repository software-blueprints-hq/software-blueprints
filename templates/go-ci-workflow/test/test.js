// Runs inside a project the CLI has just installed this template into.
const assert = require('assert');
const fs = require('fs');
const { spawnSync } = require('child_process');
const yaml = require('js-yaml');
const { checkWorkflow, docker, dockerReady, fail, write } = require('../../../scripts/template-helpers');

const workflow = '.github/workflows/ci.yml';
checkWorkflow(workflow);
const { updates } = yaml.load(fs.readFileSync('.github/dependabot.yml', 'utf8'));
assert.deepStrictEqual(updates.map((u) => u['package-ecosystem']), ['github-actions', 'gomod']);
console.log('dependabot ok');
if (!dockerReady('commands')) process.exit(0);

// Run the workflow's own commands, in order. The lint action runs "golangci-lint run" with the version it is given.
const { steps } = yaml.load(fs.readFileSync(workflow, 'utf8')).jobs.test;
const lint = steps.find((s) => s.uses?.startsWith('golangci/golangci-lint-action@'));
const commands = steps.filter((s) => s.run || s === lint).map((s) => s.run || 'golangci-lint run');
const name = `sb-go-ci-${process.pid}`;
const config = fs.readFileSync('.golangci.yml', 'utf8');
const passing = {
  '.golangci.yml': config,
  'go.mod': 'module example.com/sample\n\ngo 1.27\n',
  'sum.go': 'package sample\n\n// Sum adds two numbers.\nfunc Sum(a, b int) int { return a + b }\n',
  'sum_test.go': 'package sample\n\nimport "testing"\n\nfunc TestSum(t *testing.T) {\n\tif got := Sum(1, 2); got != 3 {\n\t\tt.Fatalf("got %d", got)\n\t}\n}\n',
};
/** Returns the command that failed, after checking that it failed for the expected reason. */
function firstFailure(label, changes = {}, reason = /^/) {
  for (const [f, text] of Object.entries({ ...passing, ...changes })) write(`cases/${label}/${f}`, text);
  docker('cp', `cases/${label}`, `${name}:/work/${label}`);
  return commands.find((c) => {
    const { status, stdout, stderr } = spawnSync('docker', ['exec', '-w', `/work/${label}`, name, 'sh', '-c', c], { encoding: 'utf8' });
    if (status !== 0) assert.match(stdout + stderr, reason, `${label}: ${stdout}${stderr}`);
    if (status !== 0 && label === 'good') console.log(stdout + stderr);
    return status !== 0;
  });
}
try {
  docker('run', '-d', '--init', '--name', name, '-w', '/work', `golangci/golangci-lint:${lint.with.version}`, 'sleep', '900');
  const [tidy, lintRun, test] = commands;

  assert.strictEqual(firstFailure('good'), undefined);
  docker('exec', '-w', '/work/good', name, 'golangci-lint', 'config', 'verify');
  assert.strictEqual(firstFailure('untidy', { 'go.mod': `${passing['go.mod']}\nrequire golang.org/x/sync v0.10.0\n` }, /-require golang.org\/x\/sync/), tidy);
  assert.strictEqual(firstFailure('format', { 'a.go': 'package sample\n\nvar  A = 1\n' }, /gofmt/), lintRun);
  assert.strictEqual(firstFailure('unchecked', { 'a.go': 'package sample\n\nimport "os"\n\n// Clean removes a file.\nfunc Clean() { os.Remove("x") }\n' }, /errcheck/), lintRun);
  assert.strictEqual(firstFailure('wrapped', { 'a.go': 'package sample\n\nimport "io"\n\n// Done reports the end of input.\nfunc Done(err error) bool { return err == io.EOF }\n' }, /errorlint/), lintRun);
  assert.strictEqual(firstFailure('leak', { 'a.go': 'package sample\n\nimport "net/http"\n\n// Status asks for a page.\nfunc Status(url string) (int, error) {\n\tres, err := http.Get(url)\n\tif err != nil {\n\t\treturn 0, err\n\t}\n\treturn res.StatusCode, nil\n}\n' }, /bodyclose/), lintRun);
  assert.strictEqual(firstFailure('test', { 'sum_test.go': passing['sum_test.go'].replace('!= 3', '!= 4') }, /got 3/), test);
  assert.strictEqual(firstFailure('race', {
    'race_test.go': 'package sample\n\nimport (\n\t"sync"\n\t"testing"\n)\n\nfunc TestRace(t *testing.T) {\n\tvar wg sync.WaitGroup\n\tn := 0\n\tfor range 50 {\n\t\twg.Go(func() { n++ })\n\t}\n\twg.Wait()\n\tt.Log(n)\n}\n',
  }, /DATA RACE/), test);
  console.log('commands ok');
} catch (err) {
  fail(err);
} finally {
  spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
}
