## When to use it

Use it for a Python project on GitHub that uses [uv](https://docs.astral.sh/uv/) and has a `uv.lock`.

## What your project needs

Ruff and pytest as development packages, and at least one test, because pytest fails when it finds none:

```bash
uv add --dev ruff pytest
```

Before the first run, fix what Ruff can fix by itself:

```bash
uv run ruff check --fix .
uv run ruff format .
```

## What to change

- **Branch:** change `main` if your default branch has another name.
- **Python version:** use the version you run in production. A library should test several versions with a matrix.
- **Dockerfile:** if you have one, add a third block to `dependabot.yml` with `package-ecosystem: docker` to keep its base image current.

## Require it before merging

The workflow only reports a result. To block a merge when it fails, open **Settings → Rules → Rulesets** on GitHub, add a rule for `main`, and require the `test` status check.
