## When to use it

Use it for a Node.js service or command-line tool written in TypeScript. For a React or Next.js app, keep the `tsconfig.json` its starter created, because the browser build needs other settings.

## Set up the project

Put your code in `src`, with tests next to it as `name.test.ts`. Then run:

```bash
npm pkg set type=module
npm install --save-dev typescript@~6.0.3 @types/node@26 eslint@10 @eslint/js@10 typescript-eslint@8 prettier@3 eslint-config-prettier@10 vitest@5
npm pkg set scripts.build="tsc -p tsconfig.build.json"
npm pkg set scripts.lint="tsc && eslint . && prettier --check ."
npm pkg set scripts.format="eslint --fix . && prettier --write ."
npm pkg set scripts.test="vitest run"
```

Prettier skips what `.gitignore` lists, so `dist/` must be in there. [Node.js Repository Files](/docs/templates/node-repo-files) has one that fits.

## Use it every day

```text
npm run lint      find type errors, likely bugs and formatting differences
npm run format    fix what can be fixed automatically
npm test          run the tests once; use "npx vitest" to rerun them as you edit
npm run build     write JavaScript to dist/
```

During development you don't need a build. Node.js runs the file directly: `node --watch src/server.ts`.

The scripts have the names that [GitHub CI for Node.js](/docs/templates/node-ci-workflow) and [Node.js Dockerfile](/docs/templates/node-dockerfile) expect.

## Good to know

- **Why TypeScript 6 and not 7:** `typescript-eslint` 8.79 accepts TypeScript below 6.1. Move to 7 when it lists support.
- **Imports end in `.ts`:** write `import { add } from './add.ts'`. The build changes it to `.js`.
- **No `enum`:** Node.js can't run it without a build, so the compiler rejects it. Use `type Status = 'open' | 'closed'`.
- **In an older project**, `noUncheckedIndexedAccess` can report many errors at once. Turn it off first and enable it later.
