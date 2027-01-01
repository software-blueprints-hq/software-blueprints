// Runs inside a project the CLI has just installed this template into.
const { checkRepoFiles } = require('../../../scripts/template-helpers');

checkRepoFiles({
  ignored: [
    'node_modules/a/index.js', 'packages/api/node_modules/a/index.js', 'dist/app.js', 'build/app.js',
    'coverage/index.html', 'playwright-report/index.html', 'test-results/a/trace.zip', '.env', '.env.local', 'packages/api/.env', 'npm-debug.log', '.idea/x.xml', '.vscode/launch.json',
  ],
  kept: ['src/index.js', 'src/build/plan.js', '.env.example', 'packages/api/.env.example', 'package-lock.json', '.vscode/settings.json'],
  notInImage: ['.vscode/settings.json'],
});
