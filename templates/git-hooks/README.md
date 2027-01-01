## When to use it

Use it in any repository, in any language. It catches small mistakes before they reach a pull request, and secrets before they reach the history.

## Turn it on

[pre-commit](https://pre-commit.com) is a Python tool, but it works for every language. Each person runs this once per clone:

```bash
uv tool install pre-commit
pre-commit install
```

Git now runs the checks on every commit. The first commit takes a minute or more, because the tools are downloaded.

Check the files you already have once, and commit the fixes:

```bash
pre-commit run --all-files
```

## When a check stops your commit

Some checks fix the file and then stop, so you can look at the change. Add the file and commit again.

If Gitleaks finds a real secret, remove it and replace it with a new one. If it is a false alarm, such as an example key in a test, add `gitleaks:allow` in a comment on that line.

## Add checks for your language

For Python, add Ruff under `repos`:

```yaml
  - repo: https://github.com/astral-sh/ruff-pre-commit
    rev: 580f4ecf88124e8226fb96231fe92f115d14b339 # frozen: v0.17.8
    hooks:
      - id: ruff-check
        args: [--fix]
      - id: ruff-format
```

For anything else, run a command your project already has:

```yaml
  - repo: local
    hooks:
      - id: lint
        name: lint
        entry: npm run lint
        language: system
        pass_filenames: false
```

Keep hooks fast. If a commit takes more than a few seconds, people start to skip them, so leave the full test suite to CI.

## Hooks can be skipped

`git commit --no-verify` skips every hook, and someone may never have installed them. Run `pre-commit run --all-files` in CI too if the checks must always pass.
