## When to use it

Use it to check a web app the way a visitor uses it: in a real browser, with the real pages. It works with any framework.

Keep these tests for the few paths that must never break, such as signing in or paying. Test the details with faster unit tests.

## Set it up

```bash
npm install --save-dev @playwright/test@1.66
npx playwright install chromium
npm pkg set scripts.e2e="playwright test"
```

Add the two folders it writes to your `.gitignore`. [Node.js Repository Files](/docs/templates/node-repo-files) already lists them.

```text
/playwright-report/
/test-results/
```

## What to change

- **Start command and address:** the config runs `npm start` and expects the app on port 3000. Change both to fit your app.
- **First test:** it expects a title and a main heading (`h1`) on the home page. Change it if yours has none.
- **More browsers:** add `devices['Desktop Firefox']` or `devices['iPhone 15']` to `projects`, and install `firefox` or `webkit` here and in the workflow.

## Write a test

Find things the way a person does, by their label or visible text. Those tests keep working when the HTML changes.

```ts
import { expect, test } from '@playwright/test';

test('a visitor can sign in', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Email').fill('ada@example.com');
  await page.getByLabel('Password').fill('correct horse');
  await page.getByRole('button', { name: 'Sign in' }).click();

  await expect(page.getByText('Welcome, Ada')).toBeVisible();
});
```

Save it as `e2e/sign-in.e2e.ts`. Don't add fixed waits. `await expect(...)` already retries for up to 5 seconds.

## Use it every day

```text
npm run e2e                     run everything
npm run e2e -- --ui             watch the tests run, and step through them
npm run e2e -- -g "sign in"     run the tests with this name
npx playwright codegen localhost:3000    click through the app and get the code
npx playwright show-report      open the last report, with a recording of each failure
```

## With TypeScript Project Setup

ESLint reports files that `tsconfig.json` doesn't include. In [TypeScript Project Setup](/docs/templates/typescript-config), change that line to:

```json
"include": ["src", "e2e", "playwright.config.ts"]
```
