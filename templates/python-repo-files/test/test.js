// Runs inside a project the CLI has just installed this template into.
const { checkRepoFiles } = require('../../../scripts/template-helpers');

checkRepoFiles({
  ignored: [
    '.venv/pyvenv.cfg', 'services/api/.venv/pyvenv.cfg', 'venv/pyvenv.cfg', 'app/__pycache__/main.cpython-314.pyc', 'app/old.pyc',
    '.pytest_cache/README.md', '.mypy_cache/x.json', '.ruff_cache/x', 'notebooks/.ipynb_checkpoints/a.ipynb', '.coverage', '.coverage.host.1',
    'htmlcov/index.html', 'build/lib/app.py', 'dist/app.whl', 'src/app.egg-info/PKG-INFO',
    '.env', '.env.local', 'services/api/.env', 'debug.log', '.idea/x.xml', '.vscode/launch.json',
  ],
  kept: ['app/main.py', 'src/build/plan.py', '.env.example', 'pyproject.toml', 'uv.lock', 'requirements.txt', '.vscode/settings.json'],
  notInImage: ['.vscode/settings.json'],
});
