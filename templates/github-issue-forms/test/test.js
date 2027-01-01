// Runs inside a project the CLI has just installed this template into.
// GitHub silently hides a form that breaks one of its rules, so check those rules here.
// https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/syntax-for-githubs-form-schema
const assert = require('assert');
const fs = require('fs');
const yaml = require('js-yaml');

const load = (f) => yaml.load(fs.readFileSync(`.github/ISSUE_TEMPLATE/${f}`, 'utf8'));
const only = (object, allowed, where) => {
  for (const key of Object.keys(object)) assert(allowed.includes(key), `${where}: "${key}" is not allowed`);
};
const ATTRIBUTES = {
  input: ['label', 'description', 'placeholder', 'value'],
  textarea: ['label', 'description', 'placeholder', 'value', 'render'],
};

for (const file of ['bug_report.yml', 'feature_request.yml']) {
  const form = load(file);
  only(form, ['name', 'description', 'labels', 'body'], file);
  assert(form.name && form.description && form.body.length, `${file} needs a name, a description and a body`);
  for (const key of ['id', 'label']) {
    const values = form.body.map((field) => (key === 'id' ? field.id : field.attributes.label));
    assert.strictEqual(new Set(values).size, values.length, `${file}: each ${key} must be unique`);
  }
  for (const field of form.body) {
    only(field, ['type', 'id', 'attributes', 'validations'], file);
    assert(ATTRIBUTES[field.type], `${file}: unexpected type ${field.type}`);
    only(field.attributes, ATTRIBUTES[field.type], `${file} ${field.id}`);
    assert.match(field.id, /^[\w-]+$/);
    assert(field.attributes.label, `${file}: ${field.id} needs a label`);
    if (field.validations) assert.deepStrictEqual(field.validations, { required: true });
  }
}
console.log('forms ok');

const config = load('config.yml');
only(config, ['blank_issues_enabled', 'contact_links'], 'config.yml');
assert.strictEqual(config.blank_issues_enabled, false);
for (const link of config.contact_links) {
  assert.deepStrictEqual(Object.keys(link).sort(), ['about', 'name', 'url']);
  assert.strictEqual(new URL(link.url).protocol, 'https:');
}
console.log('config ok');

// CODEOWNERS has no "!" and no [ ] ranges, unlike .gitignore
const lines = fs.readFileSync('.github/CODEOWNERS', 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
for (const line of lines) assert.match(line, /^[^\s![\]]+( @[\w-]+(\/[\w-]+)?)+$/, `bad line: ${line}`);
assert(lines[0].startsWith('* '), 'the general rule must come first, because the last match wins');
console.log('codeowners ok');
