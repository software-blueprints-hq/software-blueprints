#!/usr/bin/env node
/**
 * Runs one blueprint's Docker verification stack exactly as a user would get it:
 * scaffold with the CLI into a temp dir, `docker compose --profile verify up` its verify service,
 * and record the outcome.
 *
 * Usage:  node scripts/verify-blueprint.js <blueprint-id> [--out verification-results]
 *         node scripts/verify-blueprint.js --list        # ids that declare a verify stack (JSON)
 *
 * Writes <out>/<id>.json: { id, status, checks, durationSeconds, verifiedAt, runUrl, tail }
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { addBlueprint, CATALOG } = require('../bin/cli.js');

const TIMEOUT_MS = 25 * 60 * 1000;

function verifiable() {
  return CATALOG.filter((e) => e.verification && e.verification.compose).map((e) => e.id);
}

/** Extract a check count from the suite's own summary line, whatever the language. */
function countChecks(output) {
  const py = output.match(/All (\d+) checks passed/);
  if (py) return Number(py[1]);
  const goPasses = output.match(/^\s*(?:[\w-]+-\d+\s+\|\s+)?--- PASS:/gm);
  return goPasses ? goPasses.length : null;
}

function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--list') {
    process.stdout.write(JSON.stringify(verifiable()));
    return 0;
  }
  const id = args[0];
  const outDir = path.resolve(args.includes('--out') ? args[args.indexOf('--out') + 1] : 'verification-results');
  const entry = CATALOG.find((e) => e.id === id);
  if (!entry || !entry.verification || !entry.verification.compose) {
    console.error(`${id}: no verification.compose declared in src/data/catalog.json`);
    return 2;
  }
  const { profile, service } = entry.verification.compose;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `sb-verify-${id}-`));
  addBlueprint(id, { root, quiet: true });
  const dir = path.join(root, 'blueprints', id);
  const project = `verify-${id}`.slice(0, 60);
  const compose = (extra, opts = {}) =>
    spawnSync('docker', ['compose', '-p', project, '--profile', profile, ...extra],
      { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });

  console.log(`▶ ${id}: docker compose --profile ${profile} up ${service}`);
  const started = Date.now();
  const run = compose(['up', '--build', '--abort-on-container-exit', '--exit-code-from', service, service],
    { timeout: TIMEOUT_MS });
  const durationSeconds = Math.round((Date.now() - started) / 1000);
  const output = `${run.stdout || ''}${run.stderr || ''}`;
  compose(['down', '-v', '--remove-orphans']);
  fs.rmSync(root, { recursive: true, force: true });

  const passed = run.status === 0;
  const runUrl = process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : null;
  const lines = output
    .replace(/\u001b\[[0-9;]*[A-Za-z]|\r/g, '')                       // ANSI codes from compose
    .split('\n')
    .filter((l) => l.startsWith(`${service}-`))                          // only the suite's own output
    .filter((l) => !/exited with code/.test(l));
  const result = {
    id,
    status: passed ? 'passed' : run.error && run.error.code === 'ETIMEDOUT' ? 'timed_out' : 'failed',
    checks: countChecks(output),
    durationSeconds,
    verifiedAt: new Date().toISOString(),
    runUrl,
    tail: lines.slice(-15).map((l) => l.replace(/^\S+\s+\|\s?/, '')),
  };
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, `${id}.json`), JSON.stringify(result, null, 2) + '\n');
  console.log(`${passed ? '✅' : '❌'} ${id}: ${result.status}, ${result.checks ?? '?'} checks, ${durationSeconds}s`);
  if (!passed) console.log(output.split('\n').slice(-60).join('\n'));
  return passed ? 0 : 1;
}

process.exit(main());
