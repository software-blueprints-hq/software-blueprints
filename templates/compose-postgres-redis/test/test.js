// Runs inside a project the CLI has just installed this template into.
const assert = require('assert');
const { spawnSync } = require('child_process');
const { dockerReady, fail, run } = require('../../../scripts/template-helpers');

if (!dockerReady('stack')) process.exit(0);

// Port 0 asks Docker for any free port, so this never collides with a database you are running.
const options = { env: { ...process.env, COMPOSE_PROJECT_NAME: `sb-compose-${process.pid}`, POSTGRES_PORT: '0', REDIS_PORT: '0' } };
const compose = (...args) => run('docker', ['compose', ...args], options);
// Over TCP with the password, the way an application connects
const sql = (query) => compose('exec', '-T', '-e', 'PGPASSWORD=app', 'postgres', 'psql', '-h', '127.0.0.1', '-U', 'app', '-d', 'app', '-Atc', query);
const redis = (...args) => compose('exec', '-T', 'redis', 'redis-cli', ...args);

try {
  compose('up', '-d', '--wait');
  assert.match(sql('SHOW server_version'), /^18\./);
  console.log('ready after --wait ok');

  for (const [service, port] of [['postgres', '5432'], ['redis', '6379']]) {
    assert.match(compose('port', service, port), /^127\.0\.0\.1:\d+$/, `${service} must be reachable from this computer only`);
  }
  console.log('local ports ok');

  sql('CREATE TABLE notes (body text); INSERT INTO notes VALUES (\'kept\')');
  redis('set', 'note', 'kept');
  compose('down');
  compose('up', '-d', '--wait');
  assert.strictEqual(sql('SELECT body FROM notes'), 'kept');
  assert.strictEqual(redis('get', 'note'), 'kept');
  console.log('data survives down and up ok');
} catch (err) {
  fail(err);
} finally {
  spawnSync('docker', ['compose', 'down', '--volumes', '--timeout', '2'], { ...options, stdio: 'ignore' });
}
