## When to use it

Use it for a Node.js or TypeScript project on GitHub that uses npm and has a `package-lock.json`.

If you also need image builds, security scans and deployments, see the [CI/CD Pipeline](/docs/devops/cicd-pipeline/overview) blueprint.

## What to change

- **Scripts:** the workflow runs `lint` and `build` only if your `package.json` has them. It always runs `test`, and fails if that script is missing.
- **Branch:** change `main` if your default branch has another name.
- **Node.js version:** use the version you run in production. A library should test several versions with a matrix.
- **Dockerfile:** if you have one, add a third block to `dependabot.yml` with `package-ecosystem: docker` to keep its base image current.

## Require it before merging

The workflow only reports a result. To block a merge when it fails, open **Settings → Rules → Rulesets** on GitHub, add a rule for `main`, and require the `test` status check.
