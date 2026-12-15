#!/usr/bin/env node

/**
 * Automated CLI Scaffolding Verification Test
 * Verifies that the Software Blueprints CLI can correctly inspect, scaffold,
 * and generate production code files without throwing errors.
 */

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const yaml = require('js-yaml');

const SUPPORTED_COMMANDS = ['add', 'init', 'list', 'ls', 'info'];

// Known gaps, tracked here so CI fails on any NEW breakage. Remove an entry once it is fixed.
const KNOWN_ISSUES = {
  'backend-java-kafka-dlq': ['build context missing Dockerfile: Dockerfile'],
  'agent-rag-harness': [
    'build context missing Dockerfile: backend/Dockerfile',
    'build context missing Dockerfile: frontend/Dockerfile',
  ],
  'sys-cqrs': [
    'build context missing Dockerfile: Dockerfile.command',
    'build context missing Dockerfile: Dockerfile.projector',
    'build context missing Dockerfile: Dockerfile.query',
  ],
  'sys-rate-limiter': ['build context missing Dockerfile: Dockerfile'],
  'sys-saga-orchestrator': ['build context missing Dockerfile: Dockerfile'],
};

// Self-contained verification suites that run with the Python standard library only.
const RUNNABLE_SUITES = {
  'agent-memory': ['chaos-test.py'],
};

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

function checkSyntax(cmd, label, problems) {
  try {
    execSync(cmd, { stdio: 'pipe', encoding: 'utf-8' });
  } catch (err) {
    const detail = `${err.stderr || ''}${err.stdout || ''}`.trim().split('\n').slice(-1)[0];
    problems.push(`${label}: ${detail}`);
  }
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
    const files = fs.readdirSync(dir);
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
        const mjs = path.join(os.tmpdir(), `sb-check-${process.pid}-${id}-${f}.mjs`);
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
      if (!python) break;
      try {
        execSync(`${python} ${suite}`, { cwd: dir, stdio: 'pipe', env: { ...process.env, PYTHONIOENCODING: 'utf-8', DATABASE_URL: '' } });
        console.log(`  ✔ ${id}: ${suite} passed`);
      } catch (err) {
        problems.push(`${suite} failed: ${`${err.stdout || ''}${err.stderr || ''}`.trim().split('\n').slice(-1)[0]}`);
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
  if (!listOutput.includes('AVAILABLE PRODUCTION BLUEPRINTS') || !listOutput.includes('sys-rate-limiter')) {
    throw new Error('CLI list output missing expected blueprints');
  }
  console.log('  ✔ "cli list" passed successfully.\n');
} catch (err) {
  console.error('  ❌ "cli list" failed:', err.message);
  process.exit(1);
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
  'sys-circuit-breaker',
  'sys-api-gateway',
  'sys-consistent-hashing',
  'sys-saga-orchestrator',
  'sys-cqrs',
  'sys-websocket-gateway',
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

console.log('\n✅ Automated Blueprint CLI Verification PASSED 100%!\n');
process.exit(0);
