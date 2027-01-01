# Project instructions

<!-- Replace every example below. Delete a section you have nothing to say in. -->

An API for customer orders. Node.js and TypeScript, with PostgreSQL.

## Commands

```bash
npm ci                            # install
npm run lint                      # types, lint and formatting
npm test                          # all tests
npx vitest run src/orders.test.ts # one file, faster while you work
npm run build
```

Before you say a task is done, run `npm run lint` and `npm test`, and report what failed.

## Where things are

- `src/routes/`: HTTP handlers. They check the input and call a service.
- `src/services/`: business rules. No HTTP or SQL here.
- `src/db/`: the only place with SQL.
- `migrations/`: never edit one that is already merged. Add a new one.

## Rules

- Money is an integer number of cents, never a decimal number.
- Every new route needs a test for success and one for bad input.
- Follow the nearest existing code. Ask before you add a dependency.
- Keep changes small. Don't reformat or rename things the task doesn't need.

## Ask first

- Deleting data or files you didn't create
- Changes to `migrations/`, `.github/` or sign-in code
- Anything that reaches a real server, sends a message or costs money

Never put passwords, keys or customer data in code, tests or commits.

## Commits and pull requests

- Start with the area: `orders: reject negative quantities`
- Say why the change is needed and how you checked it.
