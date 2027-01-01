#!/usr/bin/env node
/**
 * Computes each blueprint's maturity tier from evidence in its own doc, so the catalog
 * can never claim more than the repo backs up.
 *
 * Eight criteria (the Level 3 standard from the catalog audit):
 *   ADR, sizing math, schema (SQL), production code, Docker Compose stack,
 *   failure-mode matrix, Prometheus alert rules, automated verification (k6 / chaos / suite).
 *
 * Tier: Flagship = 7-8 criteria, Partial = 4-6, Stub = 0-3.
 *
 * Reference designs (kind "design" in the catalog) have no code of their own, so they get no tier.
 *
 * Usage:  node scripts/catalog-tiers.js          # print the table
 *         require('./catalog-tiers').computeTiers()
 */
const fs = require('fs');
const path = require('path');

const DOCS = path.resolve(__dirname, '..', 'docs');

function fences(text) {
  const out = [];
  const re = /(`{3,})([a-zA-Z0-9_-]+)?[^\n]*\n([\s\S]*?)\1/g;
  let m;
  while ((m = re.exec(text)) !== null) out.push({ lang: (m[2] || '').toLowerCase(), code: m[3] });
  return out;
}

const heading = (t, re) => t.split('\n').some((line) => /^#{2,4} /.test(line) && re.test(line));

const CRITERIA = {
  adr: (t) => /Decision Record|\bADR-\d+/i.test(t) || heading(t, /trade-?offs?|decision/i),
  sizing: (t) => heading(t, /sizing|capacity|little's law|budget|formula|calculation|math/i),
  schema: (t, f) =>
    f.some((b) => b.lang === 'sql' && /CREATE TABLE/i.test(b.code)) || heading(t, /schema|keyspace|\bddl\b|topic/i),
  code: (t, f) => f.some((b) => ['go', 'python', 'typescript', 'ts', 'java', 'rust', 'tsx'].includes(b.lang) && b.code.length > 1500),
  compose: (t, f) => f.some((b) => ['yaml', 'yml'].includes(b.lang) && /^services:/m.test(b.code)),
  failureModes: (t) => /failure[ -](mode|engineering|scenario)|runbook/i.test(t),
  alerts: (t, f) => f.some((b) => ['yaml', 'yml'].includes(b.lang) && /^groups:/m.test(b.code) && /expr:/.test(b.code)),
  verification: (t, f) =>
    f.some((b) => ['javascript', 'js'].includes(b.lang) && /from 'k6/.test(b.code)) ||
    f.some((b) => ['python', 'bash', 'sh', 'go'].includes(b.lang) && /chaos|verification suite|fault injection/i.test(b.code)) ||
    heading(t, /chaos|fault injection|load test|verification suite/i),
};

function tierFor(score) {
  if (score >= 7) return 'Flagship';
  if (score >= 4) return 'Partial';
  return 'Stub';
}

function computeTiers() {
  const { entries } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'data', 'catalog.json'), 'utf8'));
  const designs = new Set(entries.filter((e) => e.kind === 'design').map((e) => e.doc));
  const results = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (/^overview\.mdx?$/.test(e.name)) {
        const doc = path.relative(path.resolve(__dirname, '..'), full).split(path.sep).join('/');
        if (designs.has(doc)) continue;
        const text = fs.readFileSync(full, 'utf8');
        const f = fences(text);
        const met = Object.entries(CRITERIA).filter(([, test]) => test(text, f)).map(([k]) => k);
        results.push({ doc, score: met.length, tier: tierFor(met.length), met });
      }
    }
  };
  walk(DOCS);
  return results.sort((a, b) => a.doc.localeCompare(b.doc));
}

module.exports = { computeTiers, CRITERIA };

if (require.main === module) {
  const rows = computeTiers();
  const all = Object.keys(CRITERIA);
  for (const r of rows) {
    const missing = all.filter((k) => !r.met.includes(k));
    console.log(`${r.tier.padEnd(8)} ${r.score}/8  ${r.doc}${missing.length ? `   missing: ${missing.join(', ')}` : ''}`);
  }
  const count = (t) => rows.filter((r) => r.tier === t).length;
  console.log(`\nFlagship ${count('Flagship')} · Partial ${count('Partial')} · Stub ${count('Stub')} · total ${rows.length}`);
}
