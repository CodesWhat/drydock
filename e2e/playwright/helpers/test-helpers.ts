import { type APIRequestContext, type test as base, expect, type Page } from '@playwright/test';

const DEFAULT_BASE_URL = process.env.DD_PLAYWRIGHT_BASE_URL || 'http://localhost:3333';
const HEALTH_ENDPOINTS = ['/health', '/api/health'] as const;
const HEALTH_TIMEOUT_MS = 5_000;
const HEALTH_RETRY_ATTEMPTS = 3;
const HEALTH_RETRY_DELAY_MS = 1_000;

interface Credentials {
  password: string;
  username: string;
}

interface ServerAvailabilityResult {
  checkedUrls: string[];
  healthy: boolean;
}

// The QA stack's passwords are random per launch (scripts/qa-credentials.mjs),
// so there is deliberately no fallback value to guess.
function requireEnv(...names: string[]): string {
  for (const name of names) {
    const value = process.env[name];
    if (value) {
      return value;
    }
  }
  throw new Error(
    `Missing ${names.join(' or ')}. Load the per-launch QA credentials first: eval "$(node scripts/qa-credentials.mjs)"`,
  );
}

function getCredentials(): Credentials {
  return {
    username: process.env.DD_USERNAME || 'admin',
    password: requireEnv('DD_QA_ADMIN_PASSWORD', 'DD_PASSWORD'),
  };
}

function resolveHealthUrls(baseURL?: string): string[] {
  const targetBaseUrl = (baseURL || DEFAULT_BASE_URL).replace(/\/$/, '');
  return HEALTH_ENDPOINTS.map((endpoint) => `${targetBaseUrl}${endpoint}`);
}

async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function checkHealthEndpoints(
  request: APIRequestContext,
  healthUrls: string[],
): Promise<boolean> {
  for (const healthUrl of healthUrls) {
    try {
      const response = await request.get(healthUrl, { timeout: HEALTH_TIMEOUT_MS });
      if (response.ok()) {
        return true;
      }
    } catch {
      // Try the next endpoint.
    }
  }

  return false;
}

async function checkServerAvailability(
  request: APIRequestContext,
  baseURL?: string,
): Promise<ServerAvailabilityResult> {
  const checkedUrls = resolveHealthUrls(baseURL);

  for (let attempt = 1; attempt <= HEALTH_RETRY_ATTEMPTS; attempt += 1) {
    if (await checkHealthEndpoints(request, checkedUrls)) {
      return { healthy: true, checkedUrls };
    }

    if (attempt < HEALTH_RETRY_ATTEMPTS) {
      await wait(HEALTH_RETRY_DELAY_MS);
    }
  }

  return { healthy: false, checkedUrls };
}

async function isServerAvailable(request: APIRequestContext, baseURL?: string): Promise<boolean> {
  const availability = await checkServerAvailability(request, baseURL);
  return availability.healthy;
}

function registerServerAvailabilityCheck(test: typeof base): void {
  test.beforeAll(async ({ request, baseURL }) => {
    const availability = await checkServerAvailability(request, baseURL);
    expect(
      availability.healthy,
      `Playwright QA server is unavailable. Checked health endpoints: ${availability.checkedUrls.join(', ')}`,
    ).toBeTruthy();
  });
}

function getServerUnavailableMessage(baseURL?: string): string {
  const checkedUrls = resolveHealthUrls(baseURL);
  return `Playwright QA server is unavailable. Checked health endpoints: ${checkedUrls.join(', ')}`;
}

async function loginWithBasicAuth(
  page: Page,
  credentials: Credentials = getCredentials(),
): Promise<void> {
  await expect(page.getByPlaceholder('Enter your username')).toBeVisible({ timeout: 15_000 });
  await page.getByPlaceholder('Enter your username').fill(credentials.username);
  await page.getByPlaceholder('Enter your password').fill(credentials.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL('/', { timeout: 20_000 });
}

async function ensureSidebarExpanded(page: Page): Promise<void> {
  const expandButton = page.getByRole('button', { name: 'Expand sidebar' });
  if (await expandButton.isVisible().catch(() => false)) {
    await expandButton.click();
  }
}

async function dismissAnnouncementBanners(page: Page): Promise<void> {
  const controls = page.locator(
    '[data-testid$="-deprecation-banner"] button[aria-expanded="false"], [data-testid$="-dismiss-session"]:visible',
  );
  await controls
    .first()
    .waitFor({ state: 'visible', timeout: 1_500 })
    .catch(() => {});

  for (let attempt = 0; attempt < 12; attempt += 1) {
    const control = controls.first();
    if (!(await control.isVisible())) return;
    await control.click();
  }
}

async function clickSidebarNavItem(page: Page, label: string): Promise<void> {
  await dismissAnnouncementBanners(page);
  const groups: Record<string, string[]> = {
    Inventory: ['Containers', 'Images', 'Registries'],
    Fleet: ['Fleet health', 'Hosts', 'Agents'],
    Automation: ['Watchers', 'Triggers', 'Notifications'],
    Activity: ['Audit', 'Outbox', 'System logs'],
  };
  const group = Object.keys(groups).find((name) => groups[name].includes(label));
  // The accessible name carries the item's count too, as in "Inventory 21".
  const item = page
    .locator('aside nav')
    .getByRole('button', { name: new RegExp(`^${escapeRegExp(group ?? label)}(?: \\d+\\+?)?$`) });
  await expect(item).toBeVisible();
  await item.click();
  if (group)
    await page.locator('.workspace-tabs').getByRole('button', { name: label, exact: true }).click();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export {
  checkServerAvailability,
  clickSidebarNavItem,
  dismissAnnouncementBanners,
  ensureSidebarExpanded,
  escapeRegExp,
  getCredentials,
  getServerUnavailableMessage,
  isServerAvailable,
  loginWithBasicAuth,
  registerServerAvailabilityCheck,
  requireEnv,
};
