## When to use it

Use it for a Go project on GitHub with a `go.mod` at the top of the repository.

## What your project needs

Commit `go.mod` and, if you have dependencies, `go.sum`. Before the first run, tidy and format the code:

```bash
go mod tidy
gofmt -w .
```

To run the same checks on your computer, [install golangci-lint](https://golangci-lint.run/docs/welcome/install/) and use:

```bash
golangci-lint run
go test -race ./...
```

`golangci-lint fmt` fixes the formatting. The race detector needs a C compiler, which GitHub's Linux runners already have.

## What to change

- **Branch:** change `main` if your default branch has another name.
- **Go version:** it comes from the `go` line in `go.mod`, so there is nothing to change here.
- **golangci-lint version:** Dependabot updates the action but not the `version` below it. Raise that one by hand.
- **Older projects:** if the linter reports hundreds of problems, set `only-new-issues: true` under `version`, add `pull-requests: read` to the permissions, and fix the old ones over time.
- **Dockerfile:** if you have one, add a third block to `dependabot.yml` with `package-ecosystem: docker` to keep its base image current.

## Require it before merging

The workflow only reports a result. To block a merge when it fails, open **Settings → Rules → Rulesets** on GitHub, add a rule for `main`, and require the `test` status check.
