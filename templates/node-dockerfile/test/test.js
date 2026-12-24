// Runs inside a project the CLI has just installed this template into.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync, execSync, spawnSync } = require('child_process');

// Both templates install .dockerignore, so the two copies must stay the same.
const shared = path.join(__dirname, '../../node-repo-files/files/dockerignore');
assert(fs.readFileSync('.dockerignore').equals(fs.readFileSync(shared)), '.dockerignore must match node-repo-files');

if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) {
  if (process.env.CI && process.platform === 'linux') throw new Error('Docker is required in CI');
  console.log('SKIPPED: Docker is not running');
  process.exit(0);
}

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A sample service that does what README.md asks for: a build script, one runtime and one development package.
fs.writeFileSync('package.json', JSON.stringify({
  name: 'sample', version: '1.0.0', private: true,
  scripts: { build: "node -e \"require('is-number'); fs.cpSync('src', 'dist', { recursive: true })\"" },
  dependencies: { ms: '2.1.3' },
  devDependencies: { 'is-number': '7.0.0' },
}));
fs.mkdirSync('src');
fs.writeFileSync('src/server.js', `
const ms = require('ms');
const server = require('http').createServer((req, res) => {
  res.statusCode = req.url === '/health' ? 200 : 404;
  res.end(ms(1000));
});
server.listen(process.env.PORT);
process.on('SIGTERM', () => server.close(() => { console.log('stopped cleanly'); process.exit(0); }));
`);
fs.writeFileSync('.env', 'SECRET=1\n');
execSync('npm install --package-lock-only --no-audit --no-fund', { stdio: 'pipe' });

const name = `sb-node-dockerfile-${process.pid}`;
(async () => {
  try {
    execFileSync('docker', ['build', '-q', '-t', name, '.'], { stdio: 'pipe', env: { ...process.env, DOCKER_BUILDKIT: '1' } });
    console.log('build ok');

    docker('run', '-d', '--name', name, '-p', '127.0.0.1::3000', name);
    let health = '';
    for (let i = 0; i < 40 && health !== 'healthy'; i++) {
      await sleep(500);
      health = docker('inspect', '-f', '{{.State.Health.Status}}', name);
    }
    assert.strictEqual(health, 'healthy', docker('logs', name));
    const response = await fetch(`http://${docker('port', name, '3000').split('\n')[0]}/health`);
    assert.strictEqual(await response.text(), '1s');
    console.log('health check ok');

    assert.notStrictEqual(docker('exec', name, 'id', '-u'), '0', 'must not run as root');
    const files = docker('exec', name, 'ls', '-A', '/app', '/app/node_modules').split(/\s+/);
    assert(files.includes('ms') && files.includes('dist'), 'the app and its packages must be in the image');
    for (const f of ['is-number', '.env', 'src', 'Dockerfile']) assert(!files.includes(f), `${f} must not be in the image`);
    console.log('user and contents ok');

    docker('stop', '-t', '10', name);
    assert.strictEqual(docker('inspect', '-f', '{{.State.ExitCode}}', name), '0', 'must exit cleanly on SIGTERM, not be killed');
    assert.match(docker('logs', name), /stopped cleanly/);
    console.log('clean stop ok');
  } finally {
    spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
    spawnSync('docker', ['rmi', '-f', name], { stdio: 'ignore' });
  }
})().catch((err) => {
  console.error(err.stderr ? String(err.stderr) : err);
  process.exitCode = 1;
});
