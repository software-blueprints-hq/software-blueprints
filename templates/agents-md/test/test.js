// Runs inside a project the CLI has just installed this template into.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const text = fs.readFileSync('AGENTS.md', 'utf8');
assert(!text.includes('\r') && text.endsWith('\n') && text.split('\n').length < 100, 'must stay short and use LF');
console.log('length ok');

// The example describes a project set up with our own TypeScript template, so its commands must exist there.
const setup = fs.readFileSync(path.resolve(__dirname, '..', '..', 'typescript-config', 'README.md'), 'utf8');
const scripts = [...text.matchAll(/npm (?:run )?(lint|test|build)\b/g)].map((m) => m[1]);
assert.deepStrictEqual([...new Set(scripts)].sort(), ['build', 'lint', 'test']);
for (const script of scripts) assert(setup.includes(`scripts.${script}=`), `the TypeScript template has no "${script}" script`);
console.log('commands ok');
