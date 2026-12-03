import { defineConfig } from '@playwright/test';

const isCI = !!process.env.CI;
const baseURL = process.env.DD_PLAYWRIGHT_BASE_URL || 'http://localhost:3333';

export default defineConfig({
  testDir: './playwright',
  fullyParallel: false,
  forbidOnly: isCI,
  // Preserve the first failure and its trace. Whole-test retries amplified
  // shared-state and request-budget failures without recovering them.
  retries: 0,
  workers: 1,
  timeout: 60_000,
  reporter: isCI ? [['html', { outputFolder: 'playwright-report', open: 'never' }]] : [['list']],

  use: {
    baseURL,
    browserName: 'chromium',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: isCI ? 'retain-on-failure' : 'off',
    // The PWA service worker proxies /api fetches once active, and requests
    // made from inside a service worker are invisible to page.route() — the
    // mock-driven specs would intermittently see live responses instead of
    // their fixtures. No spec exercises the SW itself, so block it outright.
    serviceWorkers: 'block',
  },

  projects: [
    { name: 'setup', testMatch: /auth\.setup\.ts/ },
    {
      name: 'chromium',
      testMatch: /.*\.spec\.ts/,
      testIgnore: [/login\.spec\.ts/, /v16-mobile\.spec\.ts/, /totp\.spec\.ts/, /roles\.spec\.ts/],
      use: {
        storageState: 'playwright/.auth/user.json',
      },
      dependencies: ['setup'],
    },
    {
      name: 'mobile-chromium',
      testMatch: /v16-mobile\.spec\.ts/,
      use: {
        storageState: 'playwright/.auth/user.json',
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 3,
        hasTouch: true,
        isMobile: true,
      },
      dependencies: ['setup'],
    },
    {
      name: 'login',
      testMatch: /login\.spec\.ts/,
      use: {
        storageState: { cookies: [], origins: [] },
      },
    },
    {
      // Enrolling TOTP ends every session of the account it enrolls. The spec
      // uses its own account, and still runs after the other projects so a
      // failure here can't strand them mid-run.
      name: 'totp',
      testMatch: /totp\.spec\.ts/,
      use: {
        storageState: { cookies: [], origins: [] },
      },
      dependencies: ['chromium', 'mobile-chromium', 'login'],
    },
    {
      // Signs in as the viewer, operator and admin Basic accounts. It never
      // uses admin's shared storageState, and it runs after the other
      // projects because the operator test triggers one targeted container watch.
      name: 'roles',
      testMatch: /roles\.spec\.ts/,
      use: {
        storageState: { cookies: [], origins: [] },
      },
      dependencies: ['chromium', 'mobile-chromium', 'login'],
    },
  ],
});
