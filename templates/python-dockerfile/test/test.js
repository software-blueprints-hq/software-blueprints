// Runs inside a project the CLI has just installed this template into.
const assert = require('assert');
const { spawnSync } = require('child_process');
const { assertSameFile, docker, dockerReady, fail, run, sleep, write } = require('../../../scripts/template-helpers');

assertSameFile('.dockerignore', 'python-repo-files/files/dockerignore');
if (!dockerReady('image')) process.exit(0);

// A sample service that does what README.md asks for: one runtime and one development package.
const pyproject = `[project]
name = "sample"
version = "1.0.0"
requires-python = ">=3.14"
dependencies = ["fastapi", "uvicorn"]

[dependency-groups]
dev = ["iniconfig"]
`;
write('pyproject.toml', pyproject);
write('app/__init__.py', '');
write('app/main.py', `from fastapi import FastAPI

app = FastAPI()


@app.get("/health")
def health():
    return {"status": "ok"}
`);
write('.env', 'SECRET=1\n');

const name = `sb-python-dockerfile-${process.pid}`;
(async () => {
  try {
    write('uv.lock', run('docker', ['run', '--rm', '-i', '-w', '/w', 'ghcr.io/astral-sh/uv:0.14.0-python3.14-trixie-slim',
      'sh', '-c', 'cat > pyproject.toml && uv lock -q && cat uv.lock'], { input: pyproject }) + '\n');
    run('docker', ['build', '-q', '-t', name, '.'], { env: { ...process.env, DOCKER_BUILDKIT: '1' } });
    console.log('build ok');

    docker('run', '-d', '--name', name, '-p', '127.0.0.1::8000', name);
    let health = '';
    for (let i = 0; i < 40 && health !== 'healthy'; i++) {
      await sleep(500);
      health = docker('inspect', '-f', '{{.State.Health.Status}}', name);
    }
    assert.strictEqual(health, 'healthy', docker('logs', name));
    const response = await fetch(`http://${docker('port', name, '8000').split('\n')[0]}/health`);
    assert.deepStrictEqual(await response.json(), { status: 'ok' });
    console.log('health check ok');

    assert.notStrictEqual(docker('exec', name, 'id', '-u'), '0', 'must not run as root');
    const files = docker('exec', name, 'sh', '-c', 'ls -A /app /app/.venv/lib/python3.14/site-packages; command -v uv || true').split(/\s+/);
    assert(files.includes('fastapi') && files.includes('app'), 'the app and its packages must be in the image');
    for (const f of ['iniconfig', '.env', 'pyproject.toml', 'Dockerfile', '/usr/local/bin/uv']) {
      assert(!files.includes(f), `${f} must not be in the image`);
    }
    console.log('user and contents ok');

    docker('stop', '-t', '10', name);
    assert.strictEqual(docker('inspect', '-f', '{{.State.ExitCode}}', name), '0', 'must exit cleanly on SIGTERM, not be killed');
    console.log('clean stop ok');
  } finally {
    spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
    spawnSync('docker', ['rmi', '-f', name], { stdio: 'ignore' });
  }
})().catch(fail);
