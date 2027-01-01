#!/usr/bin/env node

/**
 * Automated CLI Scaffolding Verification Test
 * Verifies that the Software Blueprints CLI can correctly inspect, scaffold,
 * and generate production code files without throwing errors.
 */

const { execSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const yaml = require('js-yaml');
const { extractCodeBlocks, findPrimaryBlock, FILE_LANGUAGES } = require('../bin/cli.js');
const CATALOG_ENTRIES = require('../src/data/catalog.json').entries;

const SUPPORTED_COMMANDS = ['add', 'init', 'list', 'ls', 'info'];

// Known gaps, tracked here so CI fails on any NEW breakage. Remove an entry once it is fixed.
const KNOWN_ISSUES = {};

// Self-contained verification suites that run with the Python standard library only.
const RUNNABLE_SUITES = {
  'agent-memory': ['chaos-test.py'],
  'llm-evals': ['test_evals.py'],
  'backend-job-queue': ['chaos-test.py'],
  'data-zero-downtime-migrations': ['chaos-test.py'],
  'security-webhook-signatures': ['chaos-test.py'],
  'data-query-tuning': ['chaos-test.py'],
  'backend-file-uploads': ['chaos-test.py'],
  'security-oidc-sessions': [{ script: 'chaos-test.py', requirements: 'requirements.txt' }],
  'agent-observability': [{ script: 'chaos-test.py', packages: ['pyyaml>=6,<7'] }],
  'devops-observability': [{ script: 'chaos-test.py', packages: ['pyyaml>=6,<7'] }],
  'devops-cicd-pipeline': [
    { script: 'chaos-test.py', requirements: 'requirements.txt' },
    // Dogfooding: this repository's own workflows must pass the same pipeline policy.
    { script: `ci/pipeline_lint.py "${path.resolve(__dirname, '..', '.github', 'workflows')}"`, requirements: 'requirements.txt' },
  ],
  'backend-rest-api': [{ cmd: 'go vet ./... && go test -count=1 ./...', requires: 'go' }],
  'sys-circuit-breaker': [{ cmd: 'go vet ./... && go test -count=1 ./...', requires: 'go' }],
  'devops-graceful-shutdown': [{ cmd: 'go vet ./... && go test -count=1 ./...', requires: 'go' }],
};

/** A virtualenv per requirements file content, cached in the temp dir so reruns are fast. */
function pythonEnv(python, requirementsFile) {
  const content = fs.readFileSync(requirementsFile, 'utf8');
  const key = require('crypto').createHash('sha256').update(content).digest('hex').slice(0, 12);
  const venv = path.join(os.tmpdir(), `sb-venv-${key}`);
  const venvPython = path.join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  if (!fs.existsSync(path.join(venv, '.ready'))) {
    execSync(`${python} -m venv "${venv}"`, { stdio: 'pipe' });
    execSync(`"${venvPython}" -m pip install -q --disable-pip-version-check -r "${requirementsFile}"`, { stdio: 'pipe' });
    fs.writeFileSync(path.join(venv, '.ready'), content);
  }
  return venvPython;
}

function hasTool(bin) {
  try {
    execSync(`${bin} version`, { stdio: 'ignore' });
    return true;
  } catch (e) {
    return false;
  }
}

function findPython() {
  for (const bin of ['python3', 'python']) {
    try {
      execSync(`${bin} --version`, { stdio: 'ignore' });
      return bin;
    } catch (e) {
      // try the next candidate
    }
  }
  return null;
}

/** Every file under dir, as forward-slash paths relative to it (scaffolds may nest, e.g. backend/main.py). */
function listFilesRecursive(dir, prefix = '') {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? listFilesRecursive(path.join(dir, e.name), `${prefix}${e.name}/`)
      : [`${prefix}${e.name}`]);
}

function checkSyntax(cmd, label, problems) {
  try {
    execSync(cmd, { stdio: 'pipe', encoding: 'utf-8' });
  } catch (err) {
    const detail = `${err.stderr || ''}${err.stdout || ''}`.trim().split('\n').slice(-1)[0];
    problems.push(`${label}: ${detail}`);
  }
}

/** The master catalog (src/data/catalog.json) is the single source of truth: check it hard. */
function validateCatalog(docsDir) {
  const problems = [];
  const root = path.resolve(__dirname, '..');
  const { entries } = JSON.parse(fs.readFileSync(path.join(root, 'src', 'data', 'catalog.json'), 'utf8'));
  const KINDS = ['blueprint', 'component', 'tool', 'case-study', 'design', 'template', 'reference'];
  const ids = new Set();
  const names = new Map();
  for (const e of entries) {
    const where = `catalog entry "${e.id}"`;
    for (const field of ['id', 'kind', 'title', 'area', 'url', 'summary']) {
      if (!e[field]) problems.push(`${where} is missing "${field}"`);
    }
    if (!/^[a-z0-9-]+$/.test(e.id || '')) problems.push(`${where}: id must be lowercase kebab-case`);
    if (!KINDS.includes(e.kind)) problems.push(`${where}: unknown kind "${e.kind}"`);
    if (ids.has(e.id)) problems.push(`${where} is duplicated`);
    ids.add(e.id);
    for (const name of [e.id, ...(e.aliases || [])]) {
      if (names.has(name) && names.get(name) !== e.id) problems.push(`"${name}" is used by both ${names.get(name)} and ${e.id}`);
      names.set(name, e.id);
    }
    if (e.doc) {
      if (!e.shortTitle || e.shortTitle.length > 40) problems.push(`${where}: needs a shortTitle of at most 40 characters (its sidebar label)`);
      if (!fs.existsSync(path.join(root, e.doc))) problems.push(`${where}: doc ${e.doc} does not exist`);
      if (e.url !== '/' + e.doc.replace(/\.mdx?$/, '')) problems.push(`${where}: url ${e.url} does not match doc ${e.doc}`);
    }
    // The site says "tests run in CI" for ciSuite entries, so it must match the suites this script runs.
    const runsInCi = ['template', 'reference'].includes(e.kind) || (Boolean(RUNNABLE_SUITES[e.id]) && TEST_BLUEPRINTS.includes(e.id));
    if (Boolean(e.verification && e.verification.ciSuite) !== runsInCi) {
      problems.push(`${where}: verification.ciSuite must be ${runsInCi} to match RUNNABLE_SUITES`);
    }
    if (['blueprint', 'case-study', 'design'].includes(e.kind) && !(e.stack && e.stack.length)) {
      problems.push(`${where}: blueprints need a "stack"`);
    }
    // The main file must hold the language its name promises, e.g. not Python saved as index.ts.
    if (e.scaffold && e.doc && ['blueprint', 'case-study', 'component'].includes(e.kind)) {
      const ext = path.extname(e.scaffold.defaultFilename);
      const main = findPrimaryBlock(extractCodeBlocks(fs.readFileSync(path.join(root, e.doc), 'utf8')), e.scaffold.defaultFilename);
      if (!(FILE_LANGUAGES[ext] || []).includes(main.lang)) {
        problems.push(`${where}: ${e.scaffold.defaultFilename} would hold "${main.lang || 'plain text'}"`);
      }
    }
  }
  // Completeness: every blueprint and component doc in docs/ must be in the catalog
  const listed = new Set(entries.map((e) => e.doc).filter(Boolean));
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((x) =>
    x.isDirectory() ? walk(path.join(d, x.name)) : /\.mdx?$/.test(x.name) && d !== docsDir ? [path.join(d, x.name)] : []);
  for (const doc of walk(docsDir)) {
    const rel = path.relative(root, doc).split(path.sep).join('/');
    if (!listed.has(rel)) problems.push(`${rel} is not in src/data/catalog.json`);
  }
  // A page may only name its blueprint: status, stack and test text come from the catalog.
  const pages = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((x) =>
    x.isDirectory() ? pages(path.join(d, x.name)) : /\.mdx?$/.test(x.name) ? [path.join(d, x.name)] : []);
  for (const page of pages(docsDir)) {
    const rel = path.relative(root, page).split(path.sep).join('/');
    for (const [tag] of fs.readFileSync(page, 'utf8').matchAll(/<BlueprintVerificationBadge[\s\S]*?\/>/g)) {
      const id = (tag.match(/^<BlueprintVerificationBadge blueprintId="([^"]+)" \/>$/) || [])[1];
      const entry = entries.find((e) => e.id === id);
      if (!entry || entry.doc !== rel || !entry.verification) {
        problems.push(`${rel}: verification badge must be just blueprintId, naming this page's own catalog entry`);
      }
    }
  }
  // Generated index must be current
  const { buildIndex, staleTemplates, INDEX_JSON } = require('./build-catalog');
  for (const f of staleTemplates()) {
    problems.push(`${path.relative(root, f)} does not match templates/: run \`node scripts/build-catalog.js --write\``);
  }
  const onDisk = fs.existsSync(INDEX_JSON) ? fs.readFileSync(INDEX_JSON, 'utf8').replace(/\r\n/g, '\n') : '';
  if (onDisk !== JSON.stringify(buildIndex(), null, 2) + '\n') {
    problems.push('src/data/catalogIndex.json is stale: run `node scripts/build-catalog.js --write`');
  }
  return problems;
}

/** Static checks on what a user actually gets from `add`: parseable, self-consistent, runnable. */
function validateScaffolds(rootDir) {
  console.log('▶ Step 3: Validating scaffolded projects (compose, referenced files, syntax, suites)...');
  const python = findPython();
  if (!python) console.log('  ⚠ Python not found: skipping .py syntax checks and suites.');
  const failures = [];

  const blueprintsDir = path.join(rootDir, 'blueprints');
  for (const id of fs.readdirSync(blueprintsDir)) {
    const dir = path.join(blueprintsDir, id);
    const files = listFilesRecursive(dir);
    const problems = [];

    // 1. docker-compose.yml parses, and every local file/dir it references was scaffolded
    if (files.includes('docker-compose.yml')) {
      let compose = null;
      try {
        compose = yaml.load(fs.readFileSync(path.join(dir, 'docker-compose.yml'), 'utf8'));
      } catch (err) {
        problems.push(`docker-compose.yml is not valid YAML: ${err.message.split('\n')[0]}`);
      }
      if (compose && (typeof compose.services !== 'object' || compose.services === null)) {
        problems.push('docker-compose.yml has no services');
      }
      // The nightly run depends on the verify service the catalog declares.
      const declared = (CATALOG_ENTRIES.find((e) => e.id === id) || {}).verification;
      if (compose && declared && declared.compose) {
        const svc = (compose.services || {})[declared.compose.service];
        if (!svc || !(svc.profiles || []).includes(declared.compose.profile)) {
          problems.push(`nightly verify service ${declared.compose.service} (profile ${declared.compose.profile}) missing from docker-compose.yml`);
        }
      }
      for (const [name, svc] of Object.entries((compose && compose.services) || {})) {
        for (const vol of svc.volumes || []) {
          const source = typeof vol === 'string' ? vol.split(':')[0] : vol.source;
          if (source && source.startsWith('./') && source !== './' && !fs.existsSync(path.join(dir, source))) {
            problems.push(`service ${name} mounts missing file: ${source.slice(2)}`);
          }
        }
        if (svc.build) {
          const context = typeof svc.build === 'string' ? svc.build : svc.build.context || '.';
          const dockerfile = (typeof svc.build === 'object' && svc.build.dockerfile) || 'Dockerfile';
          const rel = path.posix.join(context, dockerfile).replace(/^\.\//, '');
          if (!fs.existsSync(path.join(dir, rel))) problems.push(`build context missing Dockerfile: ${rel}`);
        }
      }
    }

    // 2. Syntax of every scaffolded script
    for (const f of files) {
      const full = path.join(dir, f);
      if (f.endsWith('.py') && python) {
        checkSyntax(`${python} -c "import ast,sys; ast.parse(open(sys.argv[1], encoding='utf-8').read())" "${full}"`, f, problems);
      } else if (f.endsWith('.js')) {
        // k6 scripts are ES modules: check them as .mjs so Node 20 and 22 agree
        const mjs = path.join(os.tmpdir(), `sb-check-${process.pid}-${id}-${f.replace(/\//g, '_')}.mjs`);
        fs.copyFileSync(full, mjs);
        checkSyntax(`node --check "${mjs}"`, f, problems);
        fs.rmSync(mjs, { force: true });
      } else if (f.endsWith('.sh')) {
        checkSyntax(`bash -n "${full}"`, f, problems);
      }
      // 3. A verification script must never be the doc's own CLI usage snippet
      if (/^chaos-test\./.test(f) && fs.readFileSync(full, 'utf8').includes('npx software-blueprints')) {
        problems.push(`${f} contains the CLI usage snippet instead of a test`);
      }
    }

    // 4. Run self-contained suites for real
    for (const suite of RUNNABLE_SUITES[id] || []) {
      // A suite is a Python script name, { script, requirements } for Python suites with pinned
      // dependencies (installed into a cached virtualenv), or { cmd, requires } for other toolchains.
      let spec = typeof suite === 'string' ? { script: suite } : suite;
      if (spec.script) spec = { ...spec, requires: 'python' };
      const available = spec.requires === 'python' ? Boolean(python) : hasTool(spec.requires);
      if (!available) {
        console.log(`  ⚠ ${id}: ${spec.requires} not installed, skipped: ${spec.cmd || spec.script}`);
        continue;
      }
      try {
        if (spec.script) {
          let py = python;
          if (spec.requirements || spec.packages) {
            try {
              let reqFile = spec.requirements && path.join(dir, spec.requirements);
              if (spec.packages) {                       // inline list, e.g. ['pyyaml>=6,<7']
                reqFile = path.join(os.tmpdir(), `sb-req-${id}.txt`);
                fs.writeFileSync(reqFile, spec.packages.join('\n') + '\n');
              }
              py = pythonEnv(python, reqFile);
            } catch (err) {
              // No package index here (offline, proxy): skip locally, but CI must always install and run.
              if (process.env.CI) throw err;
              console.log(`  ⚠ ${id}: could not install ${spec.requirements || spec.packages.join(' ')} (no package index?), skipped ${spec.script}`);
              continue;
            }
          }
          spec = { ...spec, cmd: `"${py}" ${spec.script}` };
        }
        execSync(spec.cmd, { cwd: dir, stdio: 'pipe', env: { ...process.env, PYTHONIOENCODING: 'utf-8', DATABASE_URL: '' } });
        console.log(`  ✔ ${id}: ${spec.cmd} passed`);
      } catch (err) {
        problems.push(`${spec.cmd} failed: ${`${err.stdout || ''}${err.stderr || ''}`.trim().split('\n').slice(-1)[0]}`);
      }
    }

    const known = KNOWN_ISSUES[id] || [];
    const fresh = problems.filter((p) => !known.includes(p));
    for (const p of problems.filter((p) => known.includes(p))) console.log(`  ⚠ ${id}: known issue: ${p}`);
    for (const p of fresh) failures.push(`${id}: ${p}`);
  }

  // 5. Every CLI command quoted in the docs must exist
  const docsDir = path.resolve(__dirname, '..', 'docs');
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(d, e.name)) : /\.mdx?$/.test(e.name) ? [path.join(d, e.name)] : []);
  for (const doc of walk(docsDir)) {
    for (const m of fs.readFileSync(doc, 'utf8').matchAll(/npx software-blueprints ([a-z-]+)/g)) {
      if (!SUPPORTED_COMMANDS.includes(m[1])) {
        failures.push(`${path.relative(docsDir, doc)}: documents unsupported CLI command "${m[1]}"`);
      }
    }
  }

  // 6. Master catalog: well-formed, complete, and its generated index is current
  failures.push(...validateCatalog(docsDir));

  if (failures.length > 0) {
    throw new Error(`Scaffold validation found ${failures.length} problem(s):\n    - ${failures.join('\n    - ')}`);
  }
  console.log('  ✔ Compose files parse, referenced files exist, scripts pass syntax checks, CLI commands in docs exist.\n');
}

console.log('🧪 Starting Software Blueprints Automated CLI Verification Test...\n');

// 1. Verify `bin/cli.js list`
try {
  console.log('▶ Step 1: Testing "cli list" command...');
  const listOutput = execSync('node ./bin/cli.js list', { encoding: 'utf-8' });
  if (!listOutput.includes('AVAILABLE BLUEPRINTS') || !listOutput.includes('sys-rate-limiter')) {
    throw new Error('CLI list output missing expected blueprints');
  }
  console.log('  ✔ "cli list" passed successfully.\n');
} catch (err) {
  console.error('  ❌ "cli list" failed:', err.message);
  process.exit(1);
}

// 1b. A blueprint that cannot be scaffolded must fail loudly and write nothing
{
  const { addBlueprint, BLUEPRINT_MAP } = require('../bin/cli.js');
  const meta = BLUEPRINT_MAP['sys-rate-limiter'];
  const realDoc = meta.docPath;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-cli-missing-'));
  let error = null;
  try {
    meta.docPath = 'docs/does-not-exist.md';
    addBlueprint('sys-rate-limiter', { root, quiet: true });
  } catch (err) {
    error = err;
  }
  meta.docPath = realDoc;
  const leftovers = fs.readdirSync(root);
  fs.rmSync(root, { recursive: true, force: true });
  if (!error || !/was not found/.test(error.message) || leftovers.length) {
    console.error('  ❌ a missing source document must fail and write nothing');
    process.exit(1);
  }
  console.log('  ✔ a missing source document fails without writing files.\n');
}

// 1c. Everyday templates and recipe pages, each with its own test
console.log('▶ Step 1c: Installing everyday templates and running their tests...');
if (spawnSync(process.execPath, [path.join(__dirname, 'test-templates.js')], { stdio: 'inherit' }).status !== 0) process.exit(1);

// 1d. A UI component lands in the project's own components folder
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-ui-'));
  const { status } = spawnSync(process.execPath, [path.resolve('bin/cli.js'), 'add', 'ui-buttons'], { cwd: root, stdio: 'ignore' });
  const files = listFilesRecursive(root).join();
  fs.rmSync(root, { recursive: true, force: true });
  if (status !== 0 || files !== 'components/ui/Buttons.tsx') {
    console.error(`  ❌ ui-buttons must install to components/ui/, got: ${files}`);
    process.exit(1);
  }
  console.log('  ✔ UI components install to components/ui/.\n');
}

// 2. Test scaffolding into an isolated temporary directory
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-cli-test-'));
console.log(`▶ Step 2: Testing scaffolding in sandbox: ${tmpDir}`);

const TEST_BLUEPRINTS = [
  'ui-buttons',
  'sys-rate-limiter',
  'fullstack-multi-tenant',
  'backend-java-kafka-dlq',
  'agent-rag-harness',
  'agent-supervisor',
  'agent-react-loop',
  'agent-memory',
  'llm-evals',
  'backend-job-queue',
  'data-zero-downtime-migrations',
  'devops-graceful-shutdown',
  'security-webhook-signatures',
  'data-query-tuning',
  'backend-file-uploads',
  'security-oidc-sessions',
  'backend-rest-api',
  'devops-cicd-pipeline',
  'devops-observability',
  'agent-observability',
  'sys-circuit-breaker',
  'sys-api-gateway',
  'sys-consistent-hashing',
  'sys-saga-orchestrator',
  'sys-cqrs',
  'sys-websocket-gateway',
  'sys-outbox-cdc',
  'case-collaborative-editor'
];

try {
  for (const bpId of TEST_BLUEPRINTS) {
    console.log(`  Scaffolding blueprint "${bpId}"...`);
    // Pass -y or simulate default prompt in target dir
    execSync(`node "${path.resolve('./bin/cli.js')}" add ${bpId} -y`, {
      cwd: tmpDir,
      encoding: 'utf-8',
      env: { ...process.env, CI: 'true' }
    });
  }

  // Verify that files were created recursively
  function getFilesRecursively(dir) {
    let results = [];
    const list = fs.readdirSync(dir);
    for (const file of list) {
      const fullPath = path.join(dir, file);
      const stat = fs.statSync(fullPath);
      if (stat && stat.isDirectory()) {
        results = results.concat(getFilesRecursively(fullPath));
      } else {
        results.push(fullPath);
      }
    }
    return results;
  }

  const generatedFiles = getFilesRecursively(tmpDir);
  console.log(`\n  Generated files in sandbox (${generatedFiles.length}):`);
  for (const gf of generatedFiles) {
    const rel = path.relative(tmpDir, gf);
    const size = fs.statSync(gf).size;
    console.log(`   • ${rel} (${size} bytes)`);
  }

  if (generatedFiles.length < TEST_BLUEPRINTS.length) {
    throw new Error(`Expected at least ${TEST_BLUEPRINTS.length} files, but got ${generatedFiles.length}!`);
  }

  // Verify non-zero file sizes
  for (const gf of generatedFiles) {
    const stat = fs.statSync(gf);
    if (stat.size === 0) {
      throw new Error(`Generated file ${path.basename(gf)} is empty!`);
    }
  }

  console.log('\n  ✔ All test blueprints scaffolded with non-zero byte payloads.\n');

  validateScaffolds(tmpDir);
} catch (err) {
  console.error('  ❌ Scaffolding verification failed:', err.message);
  // Cleanup
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(1);
} finally {
  // Cleanup sandbox
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    console.log('🧹 Cleaned up temporary test directory.');
  } catch (e) {
    // ignore
  }
}

console.log('\n✅ Automated Blueprint CLI Verification passed.\n');
process.exit(0);
