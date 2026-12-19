#!/usr/bin/env node
/**
 * Merges per-blueprint results from verify-blueprint.js into src/data/verificationResults.json,
 * the file the Verification Matrix renders. Blueprints not in this run keep their previous entry.
 *
 * Usage: node scripts/merge-verification.js <results-dir>
 */
const fs = require('fs');
const path = require('path');

const TARGET = path.resolve(__dirname, '..', 'src', 'data', 'verificationResults.json');
const dir = process.argv[2] || 'verification-results';

const current = fs.existsSync(TARGET) ? JSON.parse(fs.readFileSync(TARGET, 'utf8')) : {};
const files = fs.existsSync(dir)
  ? fs.readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.json'))
  : [];
for (const f of files) {
  const r = JSON.parse(fs.readFileSync(path.join(dir, String(f)), 'utf8'));
  const prev = current[r.id] || {};
  current[r.id] = {
    status: r.status,
    checks: r.checks,
    lastRun: r.verifiedAt,
    lastPassed: r.status === 'passed' ? r.verifiedAt : prev.lastPassed || null,
    durationSeconds: r.durationSeconds,
    runUrl: r.runUrl,
  };
}
const sorted = Object.fromEntries(Object.entries(current).sort(([a], [b]) => a.localeCompare(b)));
fs.writeFileSync(TARGET, JSON.stringify(sorted, null, 2) + '\n');
console.log(`merged ${files.length} result(s) into ${path.relative(process.cwd(), TARGET)}`);
