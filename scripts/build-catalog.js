#!/usr/bin/env node
/**
 * Builds src/data/catalogIndex.json from the master catalog (src/data/catalog.json) plus evidence
 * computed from the repo itself:
 *   - tier, score and missing criteria for each blueprint doc (scripts/catalog-tiers.js)
 *   - the exact files `npx software-blueprints add <id>` writes (by scaffolding into a temp dir)
 *
 * It also turns each everyday template (templates/<id>/) into a catalog entry and a docs page.
 * Edit the template, never those two.
 *
 * The site reads only this generated file and catalog.json, so pages can never disagree with
 * the docs. scripts/test-cli.js fails when the committed index is stale.
 *
 * Usage:  node scripts/build-catalog.js            # print a summary
 *         node scripts/build-catalog.js --write    # regenerate the index, template entries and template pages
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { computeTiers, CRITERIA } = require('./catalog-tiers');
const { loadTemplate, templateIds } = require('../bin/templates');

const ROOT = path.resolve(__dirname, '..');
const CATALOG_JSON = path.join(ROOT, 'src', 'data', 'catalog.json');
const INDEX_JSON = path.join(ROOT, 'src', 'data', 'catalogIndex.json');

const PAGES_DIR = path.join(ROOT, 'docs', 'templates');
const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n') : '');

function templateEntry(t) {
  return {
    id: t.id,
    kind: t.kind,
    title: t.title,
    shortTitle: t.shortTitle,
    area: 'templates',
    pillar: 'Everyday Templates',
    url: `/docs/templates/${t.id}`,
    summary: t.summary,
    tags: t.tags,
    stack: t.stack,
    doc: `docs/templates/${t.id}.mdx`,
    language: t.language,
    aliases: t.aliases,
    verification: { ...t.verification, ciSuite: true }, // scripts/test-cli.js runs every template's test
  };
}

/** A fence longer than any run of backticks inside the file, so nested code blocks survive. */
function codeBlock(file, content) {
  const longest = Math.max(2, ...[...content.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${file.lang || 'text'}${file.target ? ` title="${file.target}"` : ''}\n${content.replace(/\n?$/, '\n')}${fence}`;
}

/** The page. A reference is its README alone; a template also shows how to install it and its files. */
function templatePage(t) {
  const repo = 'https://github.com/software-blueprints-hq/software-blueprints';
  const command = `node ../software-blueprints/bin/cli.js add ${t.id}`;
  const files = t.files.map((f) =>
    `### \`${f.target}\`\n\n${f.about}\n\n${codeBlock(f, read(path.join(t.dir, 'files', f.source)))}`);
  return `---
# Generated from templates/${t.id}/ by scripts/build-catalog.js. Edit the template, not this page.
title: ${JSON.stringify(t.title)}
description: ${JSON.stringify(t.summary)}
custom_edit_url: ${repo}/tree/main/templates/${t.id}
---

import BlueprintVerificationBadge from '@site/src/components/BlueprintVerificationBadge';

# ${t.title}

${t.summary}

<BlueprintVerificationBadge blueprintId="${t.id}" />

${t.kind === 'reference' ? '' : `## Add it to your project

From your project folder, with this repository [cloned next to it](/docs/getting-started#2-copy-it-into-your-project):

${codeBlock({ target: null, lang: 'bash' }, `${command} --dry-run\n${command}`)}

The first command only shows what would change. The second writes the files, and asks before replacing any you already have.

`}${read(path.join(t.dir, 'README.md')).trim()}

${files.length ? `## Files

${files.join('\n\n')}

` : ''}## Source and testing

The [test](${repo}/blob/main/templates/${t.id}/test/test.js) runs on every push, ${t.kind === 'reference' ? 'using the examples exactly as this page shows them' : 'in a folder the command above has installed into'}. Last reviewed on ${t.reviewed}. Licence: ${t.license}${t.source ? `, adapted from [${t.source.name}](${t.source.url})` : ''}.
`;
}

/** What catalog.json and docs/templates/ should contain, as { path: text }. */
function buildTemplates() {
  const templates = templateIds().map(loadTemplate);
  const catalog = JSON.parse(fs.readFileSync(CATALOG_JSON, 'utf8'));
  catalog.entries = [...catalog.entries.filter((e) => !['template', 'reference'].includes(e.kind)), ...templates.map(templateEntry)];
  const out = { [CATALOG_JSON]: JSON.stringify(catalog, null, 2) + '\n' };
  for (const t of templates) out[path.join(PAGES_DIR, `${t.id}.mdx`)] = templatePage(t);
  return out;
}

/** Generated files that do not match their template, including pages whose template is gone. */
function staleTemplates() {
  const expected = buildTemplates();
  const pages = fs.existsSync(PAGES_DIR) ? fs.readdirSync(PAGES_DIR).map((f) => path.join(PAGES_DIR, f)) : [];
  return [...new Set([...Object.keys(expected), ...pages])].filter((f) => read(f) !== expected[f]);
}

function writeTemplates() {
  const expected = buildTemplates();
  fs.mkdirSync(PAGES_DIR, { recursive: true });
  for (const f of staleTemplates()) {
    if (f in expected) fs.writeFileSync(f, expected[f], 'utf8');
    else fs.rmSync(f);
    console.log(`${f in expected ? 'Wrote' : 'Removed'} ${path.relative(process.cwd(), f)}`);
  }
}

function buildIndex() {
  const { addBlueprint, projectFiles } = require('../bin/cli.js');
  const { entries } = JSON.parse(fs.readFileSync(CATALOG_JSON, 'utf8'));
  const tiers = Object.fromEntries(computeTiers().map((t) => [t.doc, t]));
  const criteria = Object.keys(CRITERIA);
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-catalog-'));
  const index = {};
  try {
    for (const e of entries) {
      const item = {};
      const t = e.doc ? tiers[e.doc] : undefined;
      if (t) {
        item.tier = t.tier;
        item.score = t.score;
        item.missing = criteria.filter((c) => !t.met.includes(c));
      }
      if (e.kind === 'template' || e.kind === 'component') {
        item.files = projectFiles(e.id).map((f) => f.target).sort();
        item.command = `npx software-blueprints add ${e.id}`;
      } else if (e.scaffold) {
        const root = path.join(sandbox, e.id);
        const written = addBlueprint(e.id, { root, quiet: true });
        const dir = path.join(root, 'blueprints', e.id);
        item.files = written
          .map((f) => path.relative(dir, f).split(path.sep).join('/'))
          .sort();
        item.command = `npx software-blueprints add ${e.id}`;
      }
      index[e.id] = item;
    }
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
  return index;
}

module.exports = { buildIndex, staleTemplates, INDEX_JSON, CATALOG_JSON };

if (require.main === module) {
  if (process.argv.includes('--write')) writeTemplates(); // before cli.js reads the catalog
  const index = buildIndex();
  if (process.argv.includes('--write')) {
    fs.writeFileSync(INDEX_JSON, JSON.stringify(index, null, 2) + '\n', 'utf8');
    console.log(`Wrote ${path.relative(process.cwd(), INDEX_JSON)} (${Object.keys(index).length} entries)`);
  } else {
    const n = (tier) => Object.values(index).filter((i) => i.tier === tier).length;
    console.log(`${Object.keys(index).length} entries · Flagship ${n('Flagship')} · Partial ${n('Partial')} · Stub ${n('Stub')}`);
  }
}
