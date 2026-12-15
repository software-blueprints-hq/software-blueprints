#!/usr/bin/env node
/**
 * Builds src/data/catalogIndex.json from the master catalog (src/data/catalog.json) plus evidence
 * computed from the repo itself:
 *   - tier, score and missing criteria for each blueprint doc (scripts/catalog-tiers.js)
 *   - the exact files `npx software-blueprints add <id>` writes (by scaffolding into a temp dir)
 *
 * The site reads only this generated file and catalog.json, so pages can never disagree with
 * the docs. scripts/test-cli.js fails when the committed index is stale.
 *
 * Usage:  node scripts/build-catalog.js            # print a summary
 *         node scripts/build-catalog.js --write    # regenerate src/data/catalogIndex.json
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { computeTiers, CRITERIA } = require('./catalog-tiers');

const ROOT = path.resolve(__dirname, '..');
const CATALOG_JSON = path.join(ROOT, 'src', 'data', 'catalog.json');
const INDEX_JSON = path.join(ROOT, 'src', 'data', 'catalogIndex.json');

function buildIndex() {
  const { addBlueprint } = require('../bin/cli.js');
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
      if (e.scaffold) {
        const root = path.join(sandbox, e.id);
        const written = addBlueprint(e.id, { root, quiet: true });
        const dir = path.join(root, 'blueprints', e.id);
        item.files = written
          .map((f) => path.relative(fs.existsSync(dir) ? dir : root, f).split(path.sep).join('/'))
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

module.exports = { buildIndex, INDEX_JSON, CATALOG_JSON };

if (require.main === module) {
  const index = buildIndex();
  if (process.argv.includes('--write')) {
    fs.writeFileSync(INDEX_JSON, JSON.stringify(index, null, 2) + '\n', 'utf8');
    console.log(`Wrote ${path.relative(process.cwd(), INDEX_JSON)} (${Object.keys(index).length} entries)`);
  } else {
    const n = (tier) => Object.values(index).filter((i) => i.tier === tier).length;
    console.log(`${Object.keys(index).length} entries · Flagship ${n('Flagship')} · Partial ${n('Partial')} · Stub ${n('Stub')}`);
  }
}
