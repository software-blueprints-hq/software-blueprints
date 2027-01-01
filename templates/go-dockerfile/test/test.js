// Runs inside a project the CLI has just installed this template into.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { docker, dockerReady, fail, run, sleep, write } = require('../../../scripts/template-helpers');

if (!dockerReady('image')) process.exit(0);

// Build exactly the server the page shows.
const readme = fs.readFileSync(path.resolve(__dirname, '..', 'README.md'), 'utf8').replace(/\r\n/g, '\n');
write('main.go', readme.match(/```go\n([\s\S]*?)```/)[1]);
write('go.mod', 'module example.com/app\n\ngo 1.27\n');
write('.env', 'SECRET=1\n');
write('bin/old', 'x\n');

const name = `sb-go-dockerfile-${process.pid}`;
const build = (...args) => run('docker', ['build', '-q', ...args, '.'], { env: { ...process.env, DOCKER_BUILDKIT: '1' } });
(async () => {
  try {
    build('-t', name);
    console.log('build ok');
    const source = build('--target', 'build', '-t', `${name}-build`) && docker('run', '--rm', `${name}-build`, 'ls', '-A', '/src').split('\n');
    assert.deepStrictEqual(source.sort(), ['go.mod', 'main.go'], '.dockerignore must keep everything else out');
    console.log('dockerignore ok');

    docker('run', '-d', '--name', name, '-p', '127.0.0.1::8080', name);
    let health = '';
    for (let i = 0; i < 60 && health !== 'healthy'; i++) {
      await sleep(500);
      health = docker('inspect', '-f', '{{.State.Health.Status}}', name);
    }
    assert.strictEqual(health, 'healthy', docker('logs', name));
    const response = await fetch(`http://${docker('port', name, '8080').split('\n')[0]}/health`);
    assert.strictEqual(await response.text(), 'ok');
    assert.notStrictEqual(spawnSync('docker', ['run', '--rm', name, '-health']).status, 0, 'the check must fail when no server runs');
    console.log('health check ok');

    assert.strictEqual(docker('inspect', '-f', '{{.Config.User}}', name), '65532', 'must not run as root');
    assert.notStrictEqual(spawnSync('docker', ['exec', name, 'sh', '-c', 'true']).status, 0, 'there must be no shell');
    const megabytes = Number(docker('image', 'inspect', '-f', '{{.Size}}', name)) / 1e6;
    assert(megabytes < 30, `the image is ${megabytes} MB`);
    console.log('user and contents ok');

    docker('stop', '-t', '10', name);
    assert.strictEqual(docker('inspect', '-f', '{{.State.ExitCode}}', name), '0', 'must exit cleanly on SIGTERM, not be killed');
    console.log('clean stop ok');
  } finally {
    spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
    spawnSync('docker', ['rmi', '-f', name, `${name}-build`], { stdio: 'ignore' });
  }
})().catch(fail);
