// Runs inside a project the CLI has just installed this template into.
const assert = require('assert');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { docker, dockerReady, fail } = require('../../../scripts/template-helpers');

const source = fs.readFileSync('scripts/example.sh', 'utf8');
if (!dockerReady('script')) process.exit(0);

const lint = spawnSync('docker', ['run', '--rm', '-i', 'koalaman/shellcheck:v0.12.0', '-'], { input: source, encoding: 'utf8' });
assert.strictEqual(lint.status, 0, lint.stdout + lint.stderr);
console.log('shellcheck ok');

function check(version) {
  const name = `sb-bash-script-${version}-${process.pid}`;
  const sh = (command) => spawnSync('docker', ['exec', '-w', '/work', name, 'bash', '-c', command], { encoding: 'utf8' });
  const script = (args) => sh(`bash scripts/example.sh ${args}`);
  const fails = (args, message) => {
    const { status, stdout, stderr } = script(args);
    assert.strictEqual(status, 1, `"${args}" must fail`);
    assert.match(stderr, message);
    assert.strictEqual(stdout, '', 'errors must not go to stdout');
  };
  const outputFiles = () => sh('ls -A out').stdout.trim();
  try {
    docker('run', '-d', '--init', '--name', name, '-w', '/work', `bash:${version}`, 'sleep', '300');
    docker('cp', 'scripts', `${name}:/work/scripts`);
    assert.strictEqual(sh('mkdir -p out "my files" && echo hi > "my files/a b.txt"').status, 0);

    const help = script('--help');
    assert.strictEqual(help.status, 0);
    assert.match(help.stdout, /^Usage: example\.sh/);

    fails('', /no folder given/);
    fails('missing', /not a folder: missing/);
    fails('--wrong', /unknown option: --wrong/);
    fails('--output', /--output needs a value/);
    fails('out scripts', /only one folder/);

    assert.strictEqual(script('-n -o out "my files"').status, 0);
    assert.strictEqual(outputFiles(), '', 'a dry run must write nothing');

    const made = script('-o out "my files/"');
    assert.strictEqual(made.status, 0, made.stderr);
    assert.match(made.stdout, /^out\/my files-\d{4}-\d\d-\d\d\.tar\.gz\n$/);
    assert.match(sh(`tar -tzf "${made.stdout.trim()}"`).stdout, /my files\/a b\.txt/);
    fails('-o out "my files"', /already exists/);

    // tar fails halfway: no archive and no temporary file may stay behind
    sh('rm -rf out/* && mkdir bin && printf "#!/bin/sh\\necho half > \\$2\\nexit 2\\n" > bin/tar && chmod +x bin/tar');
    assert.notStrictEqual(sh('PATH="/work/bin:$PATH" bash scripts/example.sh -o out "my files"').status, 0);
    assert.strictEqual(outputFiles(), '', 'a failure must leave nothing behind');
    console.log(`bash ${version} ok`);
  } finally {
    spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
  }
}
try {
  check('3.2');
  check('5.3');
} catch (err) {
  fail(err);
}
