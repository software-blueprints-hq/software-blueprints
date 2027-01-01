## When to use it

Use it when you start a Go repository, or when an older one is missing some of these files.

If you already have a `.gitignore`, install with `--skip-existing` and copy over the lines you want by hand.

## What to change

- **Build folders:** `/bin/` and `/dist/` match only at the top of the repository, so a source folder such as `internal/bin/` stays in Git.
- **Workspaces:** `go.work` is ignored, because it usually points at folders on one person's computer. If your team shares one, remove those lines from both ignore files.
- **Pull request checks:** replace the test command with your own.

Commit `go.sum`. It lets Go check that everyone downloads the same dependencies.

## If the repository already has commits

Ignore rules don't affect files that Git already tracks. Untrack them once:

```bash
git rm -r --cached bin .env
```

A secret that was ever committed stays in the history, so replace it with a new one as well.

To convert files that were committed with Windows line endings:

```bash
git add --renormalize .
```

## Goes well with

[GitHub CI for Go](/docs/templates/go-ci-workflow) and [Go Dockerfile](/docs/templates/go-dockerfile), which installs the same `.dockerignore`.
