Replace `app.js`, `feature` and `abc1234` with your own file, branch and commit. `git log --oneline` shows commit IDs.

Recipes marked **Loses work** delete changes you haven't committed. Run `git status` first.

## Undo

### Undo the last commit but keep the changes

The changes stay staged, ready to commit again. Use this only before you push.

```bash
git reset --soft HEAD~1
```

### Undo the last commit and delete its changes

**Loses work.** Use this only before you push.

```bash
git reset --hard HEAD~1
```

### Undo a commit you already pushed

This adds a new commit that reverses the old one, so nobody else's history breaks.

```bash
git revert --no-edit abc1234
git push
```

### Throw away changes to one file

**Loses work.** The file goes back to its last staged or committed version.

```bash
git restore app.js
```

### Unstage a file

The changes stay in the file.

```bash
git restore --staged app.js
```

## Fix the last commit

Both recipes replace the last commit, so use them only before you push.

### Change the message

```bash
git commit --amend -m "Explain the change"
```

### Add a file you forgot

```bash
git add forgotten.js
git commit --amend --no-edit
```

## Branches

### Rename a branch, here and on GitHub

```bash
git branch -m old-name new-name
git push -u origin new-name
git push origin --delete old-name
```

Deleting the old name closes its open pull requests. To keep them, rename the branch on GitHub instead.

### Move new commits from main to their own branch

For when you committed to `main` by mistake and haven't pushed. **Loses work** that isn't committed.

```bash
git branch feature
git reset --hard origin/main
git switch feature
```

### Bring your branch up to date with main

This replays your commits on top of the latest `main`. Avoid it on a branch other people also push to.

```bash
git fetch origin
git rebase origin/main
git push --force-with-lease
```

If a conflict stops it, fix the files, `git add` them and run `git rebase --continue`. To give up, run `git rebase --abort`.

### Copy one commit to the current branch

```bash
git cherry-pick abc1234
```

### Make your branch match GitHub exactly

**Loses work**, including commits you haven't pushed.

```bash
git fetch origin
git reset --hard origin/main
```

## Files

### Set changes aside and bring them back

`--include-untracked` also takes new files, which a plain `git stash` leaves behind.

```bash
git stash push --include-untracked
git stash pop
```

### Stop tracking a file but keep it on disk

Add the file to `.gitignore` as well. Older commits still contain it, so replace any secret it held.

```bash
git rm --cached config.json
git commit -m "Stop tracking config.json"
```

### Bring back a deleted file

The first command lists the commits that deleted the file. The second takes the version from just before that commit.

```bash
git log --oneline --diff-filter=D -- app.js
git restore --source=abc1234~1 -- app.js
```

## Find and recover

### Recover a lost commit or a deleted branch

Git keeps commits for weeks after a reset or a deleted branch. Find the commit in the list, then give it a branch.

```bash
git reflog
git branch recovered abc1234
```

This doesn't bring back changes that were never committed.

### Find when some text was added or removed

```bash
git log --oneline -S "timeout"
```

### Find the commit that broke something

Give Git one commit that worked. It runs your test on the commits in between and names the first bad one.

```bash
git bisect start HEAD abc1234
git bisect run npm test
git bisect reset
```
