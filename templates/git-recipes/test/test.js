// Runs every command on the page in a new repository that has a remote.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { assertAllTested, readRecipes, run, write } = require('../../../scripts/template-helpers');

const recipes = readRecipes('git-recipes', 'bash');
const root = process.cwd();
const git = (...args) => run('git', args);
const read = (f) => fs.readFileSync(f, 'utf8').trim();
const commit = (file, text, message) => {
  write(file, `${text}\n`);
  git('add', file);
  git('commit', '-q', '-m', message);
  return git('rev-parse', '--short', 'HEAD');
};
const messages = (ref = 'HEAD') => git('log', '--format=%s', ref).split('\n');
let heading;
/** Run the published commands, with abc1234 replaced by a real commit. Returns each command's output. */
const recipe = (hash) => recipes[heading].flatMap((block) => block.split('\n')).map((line) =>
  execSync(line.replaceAll('abc1234', hash), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim());

// Each test starts on main with commits "first" (app.js = one) and "second" (app.js = two), both pushed.
const tests = {
  'Undo the last commit but keep the changes': () => {
    recipe();
    assert.deepStrictEqual(messages(), ['first']);
    assert.strictEqual(git('diff', '--cached', '--name-only'), 'app.js');
    assert.strictEqual(read('app.js'), 'two');
  },
  'Undo the last commit and delete its changes': () => {
    recipe();
    assert.deepStrictEqual(messages(), ['first']);
    assert.strictEqual(read('app.js'), 'one');
  },
  'Undo a commit you already pushed': () => {
    recipe(git('rev-parse', '--short', 'HEAD'));
    assert.deepStrictEqual(messages('origin/main'), ['Revert "second"', 'second', 'first']);
    assert.strictEqual(read('app.js'), 'one');
  },
  'Throw away changes to one file': () => {
    write('app.js', 'draft\n');
    recipe();
    assert.strictEqual(read('app.js'), 'two');
  },
  'Unstage a file': () => {
    write('app.js', 'draft\n');
    git('add', 'app.js');
    recipe();
    assert.strictEqual(git('diff', '--cached', '--name-only'), '');
    assert.strictEqual(read('app.js'), 'draft');
  },
  'Change the message': () => {
    recipe();
    assert.deepStrictEqual(messages(), ['Explain the change', 'first']);
  },
  'Add a file you forgot': () => {
    write('forgotten.js', 'x\n');
    recipe();
    assert.deepStrictEqual(messages(), ['second', 'first']);
    assert.match(git('show', '--name-only', '--format=', 'HEAD'), /forgotten\.js/);
  },
  'Rename a branch, here and on GitHub': () => {
    git('switch', '-q', '-c', 'old-name');
    git('push', '-q', '-u', 'origin', 'old-name');
    recipe();
    assert.strictEqual(git('branch', '--show-current'), 'new-name');
    const remote = git('ls-remote', '--heads', 'origin');
    assert(remote.includes('refs/heads/new-name') && !remote.includes('old-name'));
  },
  'Move new commits from main to their own branch': () => {
    commit('new.js', 'x', 'third');
    recipe();
    assert.strictEqual(git('branch', '--show-current'), 'feature');
    assert.deepStrictEqual(messages('feature'), ['third', 'second', 'first']);
    assert.deepStrictEqual(messages('main'), ['second', 'first']);
  },
  'Bring your branch up to date with main': () => {
    git('switch', '-q', '-c', 'feature');
    commit('feature.js', 'x', 'feature work');
    git('push', '-q', '-u', 'origin', 'feature');
    git('switch', '-q', 'main');
    commit('other.js', 'x', 'teammate');
    git('push', '-q');
    git('switch', '-q', 'feature');
    recipe();
    assert.deepStrictEqual(messages('origin/feature'), ['feature work', 'teammate', 'second', 'first']);
  },
  'Copy one commit to the current branch': () => {
    git('switch', '-q', '-c', 'feature');
    const wanted = commit('fix.js', 'x', 'fix');
    commit('more.js', 'x', 'more');
    git('switch', '-q', 'main');
    recipe(wanted);
    assert.deepStrictEqual(messages(), ['fix', 'second', 'first']);
  },
  'Make your branch match GitHub exactly': () => {
    commit('local.js', 'x', 'local only');
    write('app.js', 'draft\n');
    recipe();
    assert.strictEqual(git('rev-parse', 'HEAD'), git('rev-parse', 'origin/main'));
    assert.strictEqual(git('status', '--porcelain'), '');
  },
  'Set changes aside and bring them back': () => {
    write('app.js', 'draft\n');
    write('new.js', 'x\n');
    const [push, pop] = recipes[heading][0].split('\n');
    execSync(push, { stdio: 'pipe' });
    assert.strictEqual(git('status', '--porcelain'), '');
    execSync(pop, { stdio: 'pipe' });
    assert.strictEqual(read('app.js'), 'draft');
    assert(fs.existsSync('new.js'));
  },
  'Stop tracking a file but keep it on disk': () => {
    commit('config.json', '{}', 'config');
    recipe();
    assert(!git('ls-files').includes('config.json') && fs.existsSync('config.json'));
  },
  'Bring back a deleted file': () => {
    git('rm', '-q', 'app.js');
    git('commit', '-q', '-m', 'delete');
    const deleted = git('rev-parse', '--short', 'HEAD');
    assert.strictEqual(recipe(deleted)[0], `${deleted} delete`);
    assert.strictEqual(read('app.js'), 'two');
  },
  'Recover a lost commit or a deleted branch': () => {
    git('switch', '-q', '-c', 'feature');
    const lost = commit('lost.js', 'x', 'lost work');
    git('switch', '-q', 'main');
    git('branch', '-q', '-D', 'feature');
    assert(recipe(lost)[0].includes(lost), 'the reflog must list the lost commit');
    assert.deepStrictEqual(messages('recovered'), ['lost work', 'second', 'first']);
  },
  'Find when some text was added or removed': () => {
    const added = commit('app.js', 'timeout = 5', 'add timeout');
    commit('other.js', 'x', 'unrelated');
    assert.deepStrictEqual(recipe(), [`${added} add timeout`]);
  },
  'Find the commit that broke something': () => {
    const good = commit('package.json', JSON.stringify({ scripts: { test: 'node check.js' } }), 'tests');
    commit('check.js', 'process.exit(0)', 'still works');
    const bad = commit('check.js', 'process.exit(1)', 'breaks it');
    commit('a.js', 'x', 'later');
    commit('b.js', 'x', 'later still');
    // Newer Git versions put quotes around "bad".
    assert.match(recipe(good)[1], new RegExp(`${git('rev-parse', bad)} is the first '?bad'? commit`));
    assert.strictEqual(git('branch', '--show-current'), 'main');
  },
};

assertAllTested(recipes, tests);
// Ignore the settings of whoever runs this
Object.assign(process.env, { GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' });
write('gitconfig', '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n');
Object.keys(tests).forEach((name, i) => {
  heading = name;
  const dir = path.join(root, String(i));
  git('init', '-q', '--bare', `${dir}-remote`);
  git('init', '-q', dir);
  process.chdir(dir);
  git('remote', 'add', 'origin', `${dir}-remote`);
  commit('app.js', 'one', 'first');
  commit('app.js', 'two', 'second');
  git('push', '-q', '-u', 'origin', 'main');
  try {
    tests[name]();
  } catch (err) {
    err.message = `"${name}": ${err.stderr || ''}${err.message}`;
    throw err;
  } finally {
    process.chdir(root);
  }
});
console.log(`${Object.keys(tests).length} recipes ok`);
