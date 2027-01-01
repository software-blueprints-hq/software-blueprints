// Runs inside a project the CLI has just installed this template into.
const { assertSameFile, checkRepoFiles } = require('../../../scripts/template-helpers');

assertSameFile('.dockerignore', 'go-dockerfile/files/dockerignore');
checkRepoFiles({
  ignored: [
    'bin/app', 'dist/app.tar.gz', 'server.exe', 'internal/api/api.test', 'coverage.out', 'internal/api/coverage.out', 'cpu.prof',
    'go.work', 'go.work.sum', '.env', '.env.local', 'services/api/.env', 'debug.log', '.idea/x.xml', '.vscode/launch.json',
  ],
  kept: ['cmd/server/main.go', 'internal/bin/plan.go', 'internal/api/api_test.go', 'go.mod', 'go.sum', '.env.example', '.vscode/settings.json'],
  notInImage: ['.vscode/settings.json'],
});
