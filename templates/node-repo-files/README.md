## When to use it

Use it when you start a Node.js or TypeScript repository, or when an older one is missing some of these files.

If you already have a `.gitignore`, install with `--skip-existing` and copy over the lines you want by hand.

## What to change

- **Build folders:** `/dist/`, `/build/` and `/coverage/` match only at the top of the repository, so a source folder such as `src/build/` stays in Git. In a monorepo, remove the first slash to match them in every package. Do the same in `.dockerignore` by adding `**/` in front.
- **Pull request checks:** replace the test command with your own.

## If the repository already has commits

Ignore rules don't affect files that Git already tracks. Untrack them once:

```bash
git rm -r --cached node_modules .env
```

A secret that was ever committed stays in the history, so replace it with a new one as well.

To convert files that were committed with Windows line endings:

```bash
git add --renormalize .
```
