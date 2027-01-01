#!/usr/bin/env node
/**
 * Installs every everyday template with the CLI, checks the result, and runs the template's own test.
 * Recipe pages have nothing to install, so only their test runs.
 *
 * Usage: node scripts/test-templates.js [id ...]      # all of them, or just these
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { TEMPLATES_DIR, templateIds, loadTemplate } = require('../bin/templates');

// Several tests build and run containers, so run fewer at once on a computer with little memory
const PARALLEL = os.totalmem() > 12e9 ? 3 : 2;
const CLI = path.resolve(__dirname, '..', 'bin', 'cli.js');

const check = (ok, message) => { if (!ok) throw new Error(message); };
const cli = (cwd, ...args) => spawnSync(process.execPath, [CLI, 'add', ...args], { cwd, encoding: 'utf8', input: '' });
const listFiles = (dir, prefix = '') =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listFiles(path.join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`]);

function checkInstall(t, project) {
  check(cli(project, t.id, '--dry-run').status === 0 && fs.readdirSync(project).length === 0, '--dry-run must write nothing');
  const first = cli(project, t.id);
  check(first.status === 0, `install failed: ${first.stderr}`);
  check(listFiles(project).sort().join() === t.files.map((f) => f.target).sort().join(), 'installed files differ from the manifest');
  const matches = () => t.files.every((f) =>
    fs.readFileSync(path.join(project, f.target)).equals(fs.readFileSync(path.join(t.dir, 'files', f.source))));
  check(matches(), 'installed files are not identical to their source');

  // A file the user has changed is never replaced without being asked for.
  const [mine, other] = t.files.map((f) => path.join(project, f.target));
  fs.writeFileSync(mine, 'mine\n');
  if (other) fs.rmSync(other);
  check(cli(project, t.id).status === 1 && (!other || !fs.existsSync(other)), 'a conflict must fail and write nothing');
  check(cli(project, t.id, '--skip-existing').status === 0 && fs.readFileSync(mine, 'utf8') === 'mine\n' && (!other || fs.existsSync(other)),
    "--skip-existing must keep the user's file and add the rest");
  check(cli(project, t.id, '--force').status === 0 && matches(), '--force must restore every file');
}

const runTest = (t, cwd) => new Promise((resolve) => {
  const child = spawn(process.execPath, [path.join(TEMPLATES_DIR, t.id, 'test', 'test.js')], { cwd });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  child.on('close', (status) => resolve({ status, output: output.trim() }));
});

async function testTemplate(id, sandbox) {
  const started = Date.now();
  const t = loadTemplate(id);
  const project = path.join(sandbox, id, 'project');
  fs.mkdirSync(project, { recursive: true });
  if (t.kind === 'template') checkInstall(t, project);
  else check(cli(project, id).status === 1 && fs.readdirSync(project).length === 0, 'a recipe page must not install anything');

  const { status, output } = await runTest(t, project);
  check(status === 0, `test failed:\n${output}`);
  console.log(`  ✔ ${id} (${Math.round((Date.now() - started) / 1000)} s): ${output.split('\n').join(', ')}`);
  const age = Math.floor((Date.now() - Date.parse(t.reviewed)) / 86400000);
  if (age > 90) console.log(`  ⚠ ${id}: last reviewed ${age} days ago. Check its versions and update "reviewed".`);
}

async function main() {
  const queue = process.argv.length > 2 ? process.argv.slice(2) : templateIds();
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-templates-'));
  const worker = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      try {
        await testTemplate(id, sandbox);
      } catch (err) {
        console.error(`  ❌ ${id}: ${err.message}`);
        process.exitCode = 1;
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: PARALLEL }, worker));
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

main();
