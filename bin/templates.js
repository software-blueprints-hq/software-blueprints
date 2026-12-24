/**
 * Everyday templates: small sets of real files that install into a project's own root.
 *
 *   templates/<id>/template.json   manifest (single source of truth for the catalog entry and page)
 *   templates/<id>/README.md       hand-written part of the page: when to use it and what to change
 *   templates/<id>/files/          the files, stored exactly as they are installed
 *   templates/<id>/test/test.js    run by scripts/test-cli.js inside a project the CLI installed into
 *
 * A recipe page ("kind": "reference") has the same parts except files/: people read it, not install it.
 *
 * scripts/build-catalog.js --write turns each manifest into a catalog entry and a docs page.
 */
const fs = require('fs');
const path = require('path');

const TEMPLATES_DIR = path.resolve(__dirname, '..', 'templates');
const REQUIRED = ['title', 'shortTitle', 'summary', 'tags', 'stack', 'license', 'reviewed', 'verification'];

const listFiles = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath || e.path, e.name)).split(path.sep).join('/'));

const isInside = (p) => Boolean(p) && !path.posix.isAbsolute(p) && !/[\\:]/.test(p) && path.posix.normalize(p) === p && !p.startsWith('../') && p !== '..';

/** Read and check one template. Throws with every problem found, so a broken one is never installed. */
function loadTemplate(id) {
  const dir = path.join(TEMPLATES_DIR, id);
  const template = { id, dir, kind: 'template', files: [], ...JSON.parse(fs.readFileSync(path.join(dir, 'template.json'), 'utf8')) };
  const problems = REQUIRED.filter((k) => !template[k]).map((k) => `template.json is missing "${k}"`);
  if (!/^[a-z0-9-]+$/.test(id)) problems.push('the folder name must be lowercase kebab-case');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(template.reviewed || '')) problems.push('"reviewed" must be a YYYY-MM-DD date');
  for (const f of ['README.md', 'test/test.js']) {
    if (!fs.existsSync(path.join(dir, f))) problems.push(`${f} is missing`);
  }

  if (!['template', 'reference'].includes(template.kind)) problems.push(`unknown kind "${template.kind}"`);
  if ((template.kind === 'template') !== template.files.length > 0) problems.push('a template needs files, and a reference has none');

  const onDisk = new Set(fs.existsSync(path.join(dir, 'files')) ? listFiles(path.join(dir, 'files')) : []);
  const targets = new Set();
  for (const f of template.files) {
    if (!onDisk.delete(f.source)) problems.push(`files/${f.source} does not exist or is listed twice`);
    // npm leaves .gitignore and .npmrc out of packages, and git would apply a .gitignore stored here.
    if (/(^|\/)\./.test(f.source)) problems.push(`files/${f.source}: store it without the leading dot and set the dot in "target"`);
    if (!isInside(f.target)) problems.push(`target "${f.target}" must be a relative path inside the project`);
    if (targets.has(f.target)) problems.push(`target "${f.target}" is listed twice`);
    targets.add(f.target);
    if (!f.about) problems.push(`${f.target} needs an "about" line`);
  }
  for (const f of onDisk) problems.push(`files/${f} is not listed in template.json`);
  if (problems.length) throw new Error(`Template "${id}": ${problems.join('; ')}`);
  return template;
}

const templateIds = () =>
  fs.readdirSync(TEMPLATES_DIR, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();

/** The files of a template as `{ target, content }`, ready to install. */
const templateFiles = (template) =>
  template.files.map((f) => ({ target: f.target, content: fs.readFileSync(path.join(template.dir, 'files', f.source)) }));

/** Compare files with what the project already has: each is `new`, `same` or `conflict`. */
function planInstall(files, root) {
  return files.map((f) => {
    const full = path.join(root, ...f.target.split('/'));
    let state = 'new';
    if (fs.existsSync(full)) {
      if (!fs.statSync(full).isFile()) throw new Error(`${f.target} exists and is not a file. Nothing was written.`);
      state = fs.readFileSync(full).equals(Buffer.from(f.content)) ? 'same' : 'conflict';
    }
    return { ...f, full, state };
  });
}

/** Write a plan. `onConflict` is `overwrite` or `skip`; anything else refuses and writes nothing. */
function applyInstall(plan, onConflict) {
  const conflicts = plan.filter((f) => f.state === 'conflict');
  if (conflicts.length && !['overwrite', 'skip'].includes(onConflict)) {
    throw new Error(`These files already exist and differ: ${conflicts.map((f) => f.target).join(', ')}. Nothing was written.`);
  }
  const toWrite = plan.filter((f) => f.state === 'new' || (f.state === 'conflict' && onConflict === 'overwrite'));
  for (const f of toWrite) {
    fs.mkdirSync(path.dirname(f.full), { recursive: true });
    fs.writeFileSync(f.full, f.content);
  }
  return toWrite;
}

module.exports = { TEMPLATES_DIR, loadTemplate, templateIds, templateFiles, planInstall, applyInstall };
