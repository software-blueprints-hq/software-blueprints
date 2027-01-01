#!/usr/bin/env node

/**
 * Software Blueprints CLI
 * Scaffolds production architectures, distributed systems, and UI components directly into your codebase.
 * Usage: npx software-blueprints add <id>
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline/promises');
const { loadTemplate, templateFiles, planInstall, applyInstall } = require('./templates');

// ANSI Terminal Colors
const cyan = (text) => `\x1b[36m${text}\x1b[0m`;
const green = (text) => `\x1b[32m${text}\x1b[0m`;
const yellow = (text) => `\x1b[33m${text}\x1b[0m`;
const magenta = (text) => `\x1b[35m${text}\x1b[0m`;
const bold = (text) => `\x1b[1m${text}\x1b[0m`;
const dim = (text) => `\x1b[2m${text}\x1b[0m`;

// Single source of truth: src/data/catalog.json (validated by scripts/test-cli.js).
const CATALOG = require('../src/data/catalog.json').entries;

const BLUEPRINT_MAP = Object.fromEntries(
  CATALOG.filter((e) => e.scaffold).map((e) => [
    e.id,
    {
      name: e.cliName || e.title,
      kind: e.kind,
      pillar: e.pillar,
      docPath: e.doc,
      dependencies: e.scaffold.dependencies,
      defaultFilename: e.scaffold.defaultFilename,
    },
  ])
);

// Small sets of real files (templates/<id>/) that install into the project root.
const TEMPLATE_MAP = Object.fromEntries(
  CATALOG.filter((e) => e.kind === 'template').map((e) => [e.id, { name: e.title, kind: e.kind, pillar: e.pillar, dependencies: [] }])
);

const ALIASES = Object.fromEntries(CATALOG.flatMap((e) => (e.aliases || []).map((alias) => [alias, e.id])));

function printBannerImpl() {
  console.log(`
${cyan('╔═══════════════════════════════════════════════════════════════╗')}
${cyan('║')}  ${bold('Software Blueprints CLI')} ${dim('• Architecture Scaffolder')}              ${cyan('║')}
${cyan('╚═══════════════════════════════════════════════════════════════╝')}
`);
}

function printUsage() {
  printBannerImpl();
  console.log(`${bold('USAGE:')}
  ${green('npx software-blueprints')} ${cyan('add')} <id> [options]
  ${green('npx software-blueprints')} ${cyan('list')}
  ${green('npx software-blueprints')} ${cyan('info')} <id>

${bold('OPTIONS')} ${dim('(templates and UI components, which install into your own folders)')}
  --dry-run         Show what would be written, and write nothing
  --skip-existing   Keep files you already have
  --force           Overwrite files you already have

${bold('EXAMPLES:')}
  ${dim('$')} npx software-blueprints add sys-rate-limiter
  ${dim('$')} npx software-blueprints add agent-supervisor
  ${dim('$')} npx software-blueprints add ui-modals
  ${dim('$')} npx software-blueprints add node-repo-files --dry-run
  ${dim('$')} npx software-blueprints add fullstack-multi-tenant
`);
}

function listBlueprints() {
  printBannerImpl();
  console.log(bold('AVAILABLE BLUEPRINTS AND TEMPLATES:\n'));

  const grouped = {};
  for (const [id, meta] of Object.entries({ ...TEMPLATE_MAP, ...BLUEPRINT_MAP })) {
    if (!grouped[meta.pillar]) grouped[meta.pillar] = [];
    grouped[meta.pillar].push({ id, ...meta });
  }

  for (const [pillar, items] of Object.entries(grouped)) {
    console.log(`${magenta(bold(`[ ${pillar.toUpperCase()} ]`))}`);
    items.forEach((item) => {
      console.log(`  ${cyan(item.id.padEnd(26))} ${dim('→')} ${item.name}`);
    });
    console.log('');
  }

  console.log(dim(`Add any of them: npx software-blueprints add <id>\n`));
}

/**
 * A block title names the scaffolded file. Relative paths such as `backend/Dockerfile` are kept so
 * multi-context Compose stacks can be scaffolded; anything absolute or escaping the blueprint
 * directory (`..`) falls back to its bare file name.
 */
function safeRelativePath(title) {
  const normalized = path.posix.normalize(title.replace(/\\/g, '/'));
  const segments = normalized.split('/');
  if (path.posix.isAbsolute(normalized) || /^[a-zA-Z]:/.test(normalized) || segments.includes('..')) {
    return path.posix.basename(normalized);
  }
  return segments.filter((s) => s && s !== '.').join('/');
}

function extractCodeBlocks(markdownContent) {
  // Fence info string: ```lang title="file.ext" (the title is optional and names the scaffolded file)
  // A fence closes with as many backticks as it opened with, so ```` can hold code that contains ```.
  const codeBlockRegex = /(`{3,})([a-zA-Z0-9_\-]+)?([^\n]*)\n([\s\S]*?)\1/g;
  const blocks = [];
  let match;
  while ((match = codeBlockRegex.exec(markdownContent)) !== null) {
    const lang = (match[2] || '').trim().toLowerCase();
    const titleMatch = (match[3] || '').match(/title="([^"]+)"/);
    const title = titleMatch ? safeRelativePath(titleMatch[1]) : null;
    const code = match[4].trim();
    if (lang !== 'mermaid' && (code.length > 50 || title)) { // short untitled blocks are snippets; titled ones are files
      blocks.push({ lang, code, title });
    }
  }
  return blocks;
}

const FILE_LANGUAGES = {
  '.tsx': ['tsx', 'jsx', 'typescript', 'ts'],
  '.ts': ['typescript', 'ts'],
  '.go': ['go', 'golang'],
  '.py': ['python', 'py'],
  '.java': ['java'],
  '.rs': ['rust'],
};

/** The code block that is the main file: the first matching the file's extension, else the first non-config block. */
function findPrimaryBlock(codeBlocks, filename) {
  const langs = FILE_LANGUAGES[path.extname(filename)] || [];
  return codeBlocks.find((b) => langs.includes(b.lang))
    || codeBlocks.find((b) => !['sql', 'yaml', 'yml'].includes(b.lang))
    || codeBlocks[0];
}

/**
 * Templates and UI components go into the user's own folders, not blueprints/<id>/.
 * Returns their files as { target, content }, or null for a blueprint.
 */
function projectFiles(id) {
  const entry = CATALOG.find((e) => e.id === id);
  if (entry && entry.kind === 'reference') {
    throw new Error(`${entry.title} is a page to read, with nothing to install: ${path.resolve(__dirname, '..', 'templates', id, 'README.md')}`);
  }
  if (TEMPLATE_MAP[id]) return templateFiles(loadTemplate(id));
  const meta = BLUEPRINT_MAP[id];
  if (!meta || meta.kind !== 'component') return null;
  const blocks = extractCodeBlocks(fs.readFileSync(path.resolve(__dirname, '..', meta.docPath), 'utf8'));
  if (blocks.length === 0) throw new Error(`No code blocks found in ${meta.docPath}. Nothing was written.`);
  const content = findPrimaryBlock(blocks, meta.defaultFilename).code + '\n';
  return [{ target: `components/ui/${meta.defaultFilename}`, content }];
}

/** Install a template or component, asking before it changes a file that already exists. */
async function addToProject(id, files, { root = process.cwd(), dryRun, onConflict } = {}) {
  const meta = TEMPLATE_MAP[id] || BLUEPRINT_MAP[id];
  printBannerImpl();
  console.log(`${dim('Adding:')} ${bold(meta.name)} (${cyan(id)}) ${dim('to')} ${root}\n`);

  const plan = planInstall(files, root);
  const conflicts = plan.some((f) => f.state === 'conflict');
  const labels = {
    new: green('+ new      '),
    same: dim('= unchanged'),
    conflict: yellow({ skip: '- kept     ', overwrite: '! overwrite' }[onConflict] || '! differs  '),
  };
  for (const f of plan) console.log(`  ${labels[f.state]} ${f.target}`);
  console.log('');
  if (dryRun) {
    console.log('Dry run: nothing was written.\n');
    return;
  }

  if (conflicts && !onConflict && process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question('Some files already exist and differ. [k]eep yours, [o]verwrite them or [c]ancel? ')).trim().toLowerCase();
    rl.close();
    if (/^k(eep)?$/.test(answer)) onConflict = 'skip';
    else if (/^o(verwrite)?$/.test(answer)) onConflict = 'overwrite';
    else {
      console.log('Cancelled. Nothing was written.\n');
      return;
    }
  }
  if (conflicts && !onConflict) {
    throw new Error('Some files already exist and differ. Nothing was written. Use --skip-existing to keep yours, or --force to overwrite them.');
  }
  const written = applyInstall(plan, onConflict);
  console.log(`${green('✔')} Wrote ${written.length} file${written.length === 1 ? '' : 's'}.`);
  if (meta.dependencies.length) console.log(`Install its dependencies: ${cyan(`npm install ${meta.dependencies.join(' ')}`)}`);
  console.log('');
}

/**
 * Scaffold a blueprint into `<root>/blueprints/<id>` and return the absolute paths written.
 * `quiet` suppresses console output (used by scripts/build-catalog.js to list each blueprint's files).
 */
function addBlueprint(blueprintId, { root = process.cwd(), quiet = false } = {}) {
  const console = quiet ? { log() {}, error() {} } : global.console;
  const printBanner = quiet ? () => {} : printBannerImpl;
  const resolvedId = ALIASES[blueprintId] || blueprintId;
  const meta = BLUEPRINT_MAP[resolvedId];

  if (!meta) {
    if (quiet) throw new Error(`Blueprint "${blueprintId}" not found`);
    printBanner();
    console.error(`\x1b[31mError:\x1b[0m Blueprint "${blueprintId}" not found.\n`);
    console.log(`Run ${cyan('npx software-blueprints list')} to see all available blueprints.\n`);
    process.exit(1);
  }

  printBanner();
  console.log(`${dim('Scaffolding:')} ${bold(meta.name)} (${cyan(resolvedId)})`);
  console.log(`${dim('Pillar:')}      ${meta.pillar}`);

  // Resolve source document
  // Search in current directory, parent directory, or global package
  const possiblePaths = [
    path.resolve(__dirname, '..', meta.docPath),
    path.resolve(root, meta.docPath),
  ];

  let docContent = null;
  for (const p of possiblePaths) {
    if (fs.existsSync(p)) {
      docContent = fs.readFileSync(p, 'utf8');
      break;
    }
  }

  // Target output directory in user project
  const targetDir = path.join(root, 'blueprints', resolvedId);

  // Fail before writing anything: a placeholder file reported as success would hide a broken package.
  const codeBlocks = docContent ? extractCodeBlocks(docContent) : [];
  if (codeBlocks.length === 0) {
    const reason = docContent === null
      ? `source document ${meta.docPath} was not found`
      : `no code blocks found in ${meta.docPath}`;
    if (quiet) throw new Error(`Cannot scaffold "${resolvedId}": ${reason}`);
    console.error(`\n\x1b[31mError:\x1b[0m Cannot scaffold "${resolvedId}": ${reason}. Nothing was written.\n`);
    process.exit(1);
  }

  fs.mkdirSync(targetDir, { recursive: true });

  const targetFile = path.join(targetDir, meta.defaultFilename);
  const writtenFiles = [];

  if (docContent) {
    if (codeBlocks.length > 0) {
      // 1. Write primary implementation file
      const primaryBlock = findPrimaryBlock(codeBlocks, meta.defaultFilename);

      // A titled primary block is written under its own path in step 5, not duplicated as defaultFilename.
      if (!primaryBlock.title) {
        fs.writeFileSync(targetFile, primaryBlock.code + '\n', 'utf8'); // POSIX text files end with a newline
        writtenFiles.push(targetFile);
      }

      // 2. Write SQL Schema (if present)
      const sqlBlock = codeBlocks.find((b) => b.lang === 'sql');
      if (sqlBlock && meta.defaultFilename !== 'schema.sql') {
        const schemaFile = path.join(targetDir, 'schema.sql');
        fs.writeFileSync(schemaFile, sqlBlock.code + '\n', 'utf8'); // POSIX text files end with a newline
        writtenFiles.push(schemaFile);
      }

      // 3. Write Docker Compose Stack (if present)
      const dockerBlock = codeBlocks.find(
        (b) => !b.title && (b.lang === 'yaml' || b.lang === 'yml') && /^services:/m.test(b.code) // a top-level services key, not e.g. node-version:
      );
      if (dockerBlock) {
        const composeFile = path.join(targetDir, 'docker-compose.yml');
        fs.writeFileSync(composeFile, dockerBlock.code + '\n', 'utf8'); // POSIX text files end with a newline
        writtenFiles.push(composeFile);
      }

      // 4. Write Load Testing / Chaos Script (if present)
      const k6Block = codeBlocks.find(
        (b) => (b.lang === 'javascript' || b.lang === 'js') && b.code.includes('k6')
      );
      // Prefer a Python verification suite; fall back to a shell script. Without a #! line, a block is commands to read, not a test.
      const chaosBlock =
        codeBlocks.find((b) => !b.title && b.lang === 'python' && b !== primaryBlock && /chaos/i.test(b.code)) ||
        codeBlocks.find(
          (b) => !b.title && (b.lang === 'bash' || b.lang === 'sh') && b.code.startsWith('#!')
        );

      let chaosFile = null;
      if (k6Block) {
        const k6File = path.join(targetDir, 'load-test.js');
        fs.writeFileSync(k6File, k6Block.code + '\n', 'utf8'); // POSIX text files end with a newline
        writtenFiles.push(k6File);
      } else if (chaosBlock) {
        chaosFile = path.join(targetDir, chaosBlock.lang === 'python' ? 'chaos-test.py' : 'chaos-test.sh');
        fs.writeFileSync(chaosFile, chaosBlock.code + '\n', 'utf8'); // POSIX text files end with a newline
        writtenFiles.push(chaosFile);
      }

      // 5. Write explicitly named files (```lang title="nginx.conf"), e.g. configs mounted by docker-compose.yml
      for (const block of codeBlocks.filter((b) => b.title)) {
        const namedFile = path.join(targetDir, ...block.title.split('/'));
        fs.mkdirSync(path.dirname(namedFile), { recursive: true });
        fs.writeFileSync(namedFile, block.code + '\n', 'utf8');
        if (!writtenFiles.includes(namedFile)) writtenFiles.push(namedFile);
      }

      // 6. Write Companion Production README
      const readmePath = path.join(targetDir, 'README.md');
      let readmeContent = `# ${meta.name}\n\n`;
      readmeContent += `> Production Blueprint Scaffolded by [Software Blueprints](https://github.com/software-blueprints-hq/software-blueprints)\n\n`;
      readmeContent += `**Pillar:** ${meta.pillar}  \n`;
      readmeContent += `**Blueprint ID:** \`${resolvedId}\`\n\n`;

      readmeContent += `## 📦 Scaffolded Production Files\n`;
      for (const wf of writtenFiles) {
        readmeContent += `- \`${path.relative(targetDir, wf).split(path.sep).join('/')}\`\n`;
      }

      if (meta.dependencies.length > 0) {
        readmeContent += `\n## 🔧 Dependencies\n\`\`\`bash\nnpm install ${meta.dependencies.join(' ')}\n\`\`\`\n`;
      }

      if (dockerBlock) {
        readmeContent += `\n## 🐳 Start Infrastructure\n\`\`\`bash\ndocker compose up -d\n\`\`\`\n`;
      }

      if (sqlBlock) {
        readmeContent += `\n## 🗄️ Run Database Migrations\n\`\`\`bash\npsql -h localhost -U postgres -d mydb -f schema.sql\n\`\`\`\n`;
      }

      if (k6Block) {
        readmeContent += `\n## ⚡ Run Load & Concurrency Tests\n\`\`\`bash\nk6 run load-test.js\n\`\`\`\n`;
      } else if (chaosBlock) {
        readmeContent += `\n## 💥 Run Chaos & Fault-Injection Tests\n\`\`\`bash\nchmod +x ${path.basename(chaosFile)} && ./${path.basename(chaosFile)}\n\`\`\`\n`;
      }

      fs.writeFileSync(readmePath, readmeContent, 'utf8');
      writtenFiles.push(readmePath);
    }

    console.log(`\n${green('✔ Scaffolded files:')}`);
    for (const wf of writtenFiles) {
      console.log(`  ${green('+')} ${path.relative(root, wf)}`);
    }
  }

  if (meta.dependencies && meta.dependencies.length > 0) {
    console.log(`\n${bold('Next step:')} Install required dependencies:`);
    console.log(`  ${cyan(`npm install ${meta.dependencies.join(' ')}`)}\n`);
  } else {
    console.log(`\n${green('✔ No external dependencies required!')}\n`);
  }

  return writtenFiles;
}

// Main CLI Entry
async function add(target, flags) {
  const unknown = flags.find((f) => !['--dry-run', '--skip-existing', '--force', '-y', '--yes'].includes(f));
  if (unknown) throw new Error(`Unknown option ${unknown}. Nothing was written.`);
  if (flags.includes('--force') && flags.includes('--skip-existing')) throw new Error('Use --force or --skip-existing, not both.');
  const id = ALIASES[target] || target;
  const files = projectFiles(id);
  if (!files) {
    if (flags.some((f) => f.startsWith('--') && f !== '--yes')) {
      throw new Error(`${flags.join(' ')} works only with templates and UI components. Nothing was written.`);
    }
    addBlueprint(target);
    return;
  }
  await addToProject(id, files, {
    dryRun: flags.includes('--dry-run'),
    onConflict: flags.includes('--force') ? 'overwrite' : flags.includes('--skip-existing') ? 'skip' : undefined,
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const isFlag = (a) => a.startsWith('-') && a !== '--help' && a !== '-h';
  const flags = argv.filter(isFlag);
  const args = argv.filter((a) => !isFlag(a));
  const command = args[0];
  const target = args[1];

  if (!command || command === '--help' || command === '-h') {
    printUsage();
  } else if (command === 'list' || command === 'ls') {
    listBlueprints();
  } else if ((command === 'add' || command === 'init') && target) {
    await add(target, flags);
  } else if ((command === 'add' || command === 'init') && !target) {
    console.log(`\x1b[31mError:\x1b[0m Please specify a blueprint ID.\nExample: ${cyan('npx software-blueprints add sys-rate-limiter')}\n`);
    listBlueprints();
    process.exitCode = 1;
  } else if (command === 'info' && target) {
    const resolvedId = ALIASES[target] || target;
    const meta = TEMPLATE_MAP[resolvedId] || BLUEPRINT_MAP[resolvedId];
    if (meta) {
      printBannerImpl();
      console.log(`${bold('Blueprint:')}    ${meta.name}`);
      console.log(`${bold('ID:')}           ${cyan(resolvedId)}`);
      console.log(`${bold('Pillar:')}       ${meta.pillar}`);
      console.log(`${bold('Dependencies:')} ${meta.dependencies.join(', ') || 'None'}\n`);
    } else {
      console.error(`Blueprint "${target}" not found.`);
      process.exitCode = 1;
    }
  } else {
    // If user directly typed a blueprint id like `npx software-blueprints sys-rate-limiter`
    if (BLUEPRINT_MAP[command] || TEMPLATE_MAP[command] || ALIASES[command]) {
      await add(command, flags);
    } else {
      printUsage();
    }
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`\x1b[31mError:\x1b[0m ${err.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = { addBlueprint, projectFiles, extractCodeBlocks, findPrimaryBlock, FILE_LANGUAGES, BLUEPRINT_MAP, ALIASES, CATALOG };
