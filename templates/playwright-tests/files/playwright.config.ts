import { defineConfig, devices } from '@playwright/test';

const url = 'http://localhost:3000';
const ci = Boolean(process.env.CI);

export default defineConfig({
  testDir: 'e2e',
  // A name of their own, so Vitest and Jest don't pick these files up
  testMatch: '**/*.e2e.ts',
  fullyParallel: true,
  // In CI, fail if someone left a test.only behind
  forbidOnly: ci,
  // A test that passes only on the second try is reported as flaky
  retries: ci ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: url,
    // A recording of every step of a failed test
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  // Starts your app, and waits until it answers. Locally, an app that already runs is used.
  webServer: {
    command: 'npm start',
    url,
    reuseExistingServer: !ci,
  },
});
