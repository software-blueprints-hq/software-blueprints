## When to use it

Use it when you start a Python repository, or when an older one is missing some of these files.

If you already have a `.gitignore`, install with `--skip-existing` and copy over the lines you want by hand. If the repository also has a JavaScript front end, combine this `.gitignore` with the one in [Node.js Repository Files](/docs/templates/node-repo-files).

## What to change

- **Package folders:** `/build/` and `/dist/` match only at the top of the repository, so a source folder such as `src/build/` stays in Git.
- **Pull request checks:** replace the test command if you don't use uv and pytest.
- **Lock file:** commit `uv.lock`, `poetry.lock` or your pinned `requirements.txt`. None of them is ignored.

## If the repository already has commits

Ignore rules don't affect files that Git already tracks. Untrack them once, for example:

```bash
git rm -r --cached .venv .env
```

A secret that was ever committed stays in the history, so replace it with a new one as well.
