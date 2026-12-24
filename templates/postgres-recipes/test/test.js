// Runs every query on the page on a real Postgres server.
// To try another version: POSTGRES_IMAGE=postgres:15 node scripts/test-templates.js postgres-recipes
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { assertAllTested, docker, dockerReady, fail, readRecipes, run, sleep } = require('../../../scripts/template-helpers');

const recipes = readRecipes('postgres-recipes', 'sql');
const page = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8').replace(/\r\n/g, '\n');
const tables = page.match(/^```sql\n([\s\S]*?)^```/m)[1];

const name = `sb-postgres-recipes-${process.pid}`;
const psql = ['psql', '-h', '127.0.0.1', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qAt'];
const sql = (text) => run('docker', ['exec', '-i', name, ...psql], { input: text });
const rows = (text) => sql(text).split('\n').filter(Boolean);
/** Start a session that keeps running, e.g. to hold a lock. */
const background = (text) => docker('exec', '-d', name, ...psql, '-c', text);
async function until(check, what) {
  for (let i = 0; i < 60; i++) {
    const value = check();
    if (value) return value;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}

let heading;
const recipe = (block = 0) => recipes[heading][block];

// Orders 1-4 belong to Ada and 5-6 to Grace.
const seed = `
DROP TABLE IF EXISTS orders, customers;
${tables}
INSERT INTO customers (email, name) VALUES ('ada@example.com', 'Ada'), ('grace@example.com', 'Grace');
INSERT INTO orders (customer_id, status, total, created_at) VALUES
  (1, 'paid',    10, '2026-01-01 09:00+00'),
  (1, 'paid',    40, '2026-01-01 10:00+00'),
  (1, 'pending', 20, '2026-01-03 09:00+00'),
  (1, 'pending', 30, '2026-01-03 09:00+00'),
  (2, 'paid',     5, '2026-01-02 09:00+00'),
  (2, 'refunded', 7, '2026-01-07 23:59+00');
`;

const tests = {
  'Get the latest row in each group': () => {
    assert.deepStrictEqual(rows(recipe()).map((r) => r.split('|').slice(0, 2).join()), ['1,4', '2,6']);
  },
  'Get the top three rows in each group': () => {
    assert.deepStrictEqual(rows(recipe()), ['1|2|40.00', '1|4|30.00', '1|3|20.00', '2|6|7.00', '2|5|5.00']);
  },
  'Get several counts in one query': () => {
    assert.deepStrictEqual(rows(recipe()), ['6|3|55.00']);
  },
  'Count per day, including days with nothing': () => {
    assert.deepStrictEqual(rows(recipe()).map((r) => r.split('|')[1]), ['2', '1', '2', '0', '0', '0', '1']);
  },
  'Add a running total': () => {
    assert.deepStrictEqual(rows(recipe()).map((r) => r.split('|')[3]), ['10.00', '50.00', '70.00', '100.00', '5.00', '12.00']);
  },
  'Insert a row, or update it if it exists': () => {
    assert.deepStrictEqual(rows(recipe()), ['1|Ada Lovelace']);
    sql("DELETE FROM orders; DELETE FROM customers WHERE id = 1;");
    assert.match(rows(recipe())[0], /\|Ada Lovelace$/);
    assert.deepStrictEqual(rows('SELECT count(*) FROM customers'), ['2']);
  },
  'Find duplicates': () => {
    sql("INSERT INTO customers (email, name) VALUES ('ADA@example.com', 'Ada again')");
    assert.deepStrictEqual(rows(recipe()), ['ada@example.com|2|{1,3}']);
  },
  'Delete duplicates and keep the oldest': () => {
    sql("INSERT INTO customers (email, name) VALUES ('ADA@example.com', 'x'), ('Ada@example.com', 'y')");
    sql(recipe());
    assert.deepStrictEqual(rows('SELECT id FROM customers ORDER BY id'), ['1', '2']);
    sql(recipe(1));
    assert.throws(() => sql("INSERT INTO customers (email, name) VALUES ('ADA@example.com', 'z')"), /customers_email_lower/);
    // The warning on the page: a duplicate that is still in use stops the whole delete.
    sql("DROP INDEX customers_email_lower; INSERT INTO customers (email, name) VALUES ('ADA@example.com', 'x'), ('GRACE@example.com', 'y')");
    sql("INSERT INTO orders (customer_id, total) SELECT id, 1 FROM customers WHERE email = 'ADA@example.com'");
    assert.throws(() => sql(recipe()), /foreign key/);
    assert.deepStrictEqual(rows('SELECT count(*) FROM customers'), ['4']);
  },
  'Delete many rows in small batches': () => {
    sql("UPDATE orders SET created_at = now(); INSERT INTO orders (customer_id, total, created_at) SELECT 1, 1, now() - interval '2 years' FROM generate_series(1, 1500)");
    const counts = [];
    for (let i = 0; i < 2; i++) {
      sql(recipe());
      counts.push(sql('SELECT count(*) FROM orders'));
    }
    assert.deepStrictEqual(counts, ['506', '6']);
  },
  'Take the next job without two workers getting the same one': async () => {
    background(`BEGIN; ${recipe()} SELECT pg_sleep(60);`);
    await until(() => sql("SELECT count(*) FROM pg_stat_activity WHERE query LIKE '%pg_sleep(60)%' AND wait_event = 'PgSleep'") === '1', 'the first worker');
    assert.deepStrictEqual(rows(recipe()), ['4'], 'order 3 is taken by the first worker');
    assert.deepStrictEqual(rows(recipe()), [], 'no job is left');
  },
  'Page through a long list': () => {
    sql(`TRUNCATE orders RESTART IDENTITY; INSERT INTO orders (customer_id, total, created_at)
         SELECT 1, 1, '2026-01-15 10:00:00+00'::timestamptz + (n / 10 - 4) * interval '1 hour' FROM generate_series(1, 60) AS n`);
    const all = rows('SELECT id FROM orders ORDER BY created_at DESC, id DESC');
    const next = all.slice(all.indexOf('42') + 1).slice(0, 20);
    assert.deepStrictEqual(rows(recipe()).map((r) => r.split('|')[0]), next);
  },
  'Add an index without blocking writes': () => {
    sql(recipe());
    assert.deepStrictEqual(rows("SELECT indisvalid FROM pg_index WHERE indexrelid = 'orders_customer_created'::regclass"), ['t']);
    assert.throws(() => sql(`BEGIN; ${recipe().replace('orders_customer_created', 'other')} COMMIT;`), /cannot run inside a transaction/);
  },
  'Find the largest tables': () => {
    sql('INSERT INTO orders (customer_id, total) SELECT 1, 1 FROM generate_series(1, 5000)');
    assert.deepStrictEqual(rows(recipe()).map((r) => r.split('|')[0]), ['orders', 'customers']);
  },
  'Find indexes that are never used': () => {
    sql('CREATE INDEX orders_status ON orders (status)');
    assert.deepStrictEqual(rows(recipe()).map((r) => r.split('|').slice(0, 2).join()), ['orders,orders_status']);
  },
  'See which queries have run the longest': async () => {
    background('SELECT pg_sleep(61)');
    const found = await until(() => rows(recipe()).find((r) => r.includes('pg_sleep(61)')), 'the slow query');
    assert.match(found, /^\d+\|00:00:\d\d\.\d+\|active\|/);
  },
  'See what is blocking a query': async () => {
    background('BEGIN; UPDATE orders SET total = 1 WHERE id = 1; SELECT pg_sleep(62);');
    await until(() => sql("SELECT count(*) FROM pg_stat_activity WHERE query LIKE '%pg_sleep(62)%' AND wait_event = 'PgSleep'") === '1', 'the lock');
    background('UPDATE orders SET total = 2 WHERE id = 1');
    const [row] = await until(() => { const r = rows(recipe()); return r.length && r; }, 'the blocked query');
    assert.match(row, /^\d+\|UPDATE orders SET total = 2 .*\|\d+\|active\|BEGIN; UPDATE orders SET total = 1/);
  },
  'Stop a query': async () => {
    const [cancel, terminate] = recipe().split('\n');
    for (const [statement, seconds] of [[cancel, 63], [terminate, 64]]) {
      background(`SELECT pg_sleep(${seconds})`);
      const pid = await until(() => sql(`SELECT pid FROM pg_stat_activity WHERE query = 'SELECT pg_sleep(${seconds})' AND state = 'active'`), 'the query');
      assert.strictEqual(sql(statement.replace('12345', pid)), 't');
      await until(() => sql(`SELECT count(*) FROM pg_stat_activity WHERE pid = ${pid} AND state = 'active'`) === '0', 'the query to stop');
    }
  },
};

(async () => {
  assertAllTested(recipes, tests);
  if (!dockerReady('queries')) return;
  try {
    docker('run', '-d', '--name', name, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', '-e', 'TZ=UTC', process.env.POSTGRES_IMAGE || 'postgres:18.7-trixie');
    await until(() => spawnSync('docker', ['exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'], { stdio: 'ignore' }).status === 0, 'Postgres');
    for (heading of Object.keys(tests)) {
      sql("SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND backend_type = 'client backend'");
      sql(seed);
      try {
        await tests[heading]();
      } catch (err) {
        err.message = `"${heading}": ${err.message}`;
        throw err;
      }
    }
    console.log(`${Object.keys(tests).length} recipes ok`);
  } finally {
    spawnSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore' });
  }
})().catch(fail);
