## When to use it

Use it when bug reports arrive without the version or the steps, or when nobody knows who should review a change.

## What to change

- **`config.yml`:** replace `OWNER/REPO`. Then open your repository's security settings and turn on **Private vulnerability reporting**. Without it, the link doesn't work.
- **`CODEOWNERS`:** replace every `@your-org` name with a real team, or with a person such as `@octocat`. A personal account has no teams, so use people there.
- **Questions:** ask only for what you need to start work. Every extra required field means fewer reports.

The `bug` and `enhancement` labels exist in every new repository. If you renamed them, change the forms too. GitHub leaves out a label that doesn't exist.

## Check that it works

The files take effect once they are on the default branch.

- **Forms:** open **Issues → New issue**. If a form is missing, open its file on GitHub, which shows what is wrong with it.
- **Owners:** open `CODEOWNERS` on GitHub. It marks lines with unknown owners.

## Require a review from the owners

`CODEOWNERS` only asks for a review. To block a merge without one, open **Settings → Rules → Rulesets**, add a rule for `main`, and turn on **Require review from Code Owners**.

## Goes well with

The pull request template is part of the repository files for [Node.js](/docs/templates/node-repo-files), [Python](/docs/templates/python-repo-files) and [Go](/docs/templates/go-repo-files).
