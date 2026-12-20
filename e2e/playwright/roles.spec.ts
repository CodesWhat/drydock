import { expect, type Page, test } from '@playwright/test';
import { registerServerAvailabilityCheck, requireEnv } from './helpers/test-helpers';

// Per-role access against the QA stack. qa-compose.yml configures `viewer` and
// `operator` Basic accounts next to `admin`; each describe signs in through the
// login form and checks one action the role may take and one it may not.
// Denials are asserted over HTTP from the signed-in page, so the same-origin
// and CSRF checks pass and any 403 is the role gate, not a CSRF refusal. The
// UI hides the buttons for denied actions, so clicking them proves nothing.

registerServerAvailabilityCheck(test);

test.use({ storageState: { cookies: [], origins: [] } });
test.describe.configure({ mode: 'serial' });

const ROLE_DENIED = 'Role does not permit this action';

interface ApiAnswer {
  status: number;
  body: { error?: string; details?: { reason?: string }; data?: unknown } | null;
}

async function signIn(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/login');
  await expect(page.getByPlaceholder('Enter your username')).toBeVisible({ timeout: 15_000 });
  await page.getByPlaceholder('Enter your username').fill(username);
  await page.getByPlaceholder('Enter your password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL('/', { timeout: 20_000 });
}

/** Calls the API from the page so the session cookie and same-origin headers apply. */
async function callApi(
  page: Page,
  method: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<ApiAnswer> {
  return page.evaluate(
    async ({ method, path, body }) => {
      const response = await fetch(path, {
        method,
        credentials: 'same-origin',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const parsed = await response.json().catch(() => null);
      return { status: response.status, body: parsed };
    },
    { method, path, body },
  );
}

async function checkPersonalSettings(page: Page, canManageKeys: boolean) {
  await page.goto('/config?tab=profile');
  const main = page.locator('main');
  await expect(main.getByRole('button', { name: 'Profile', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(main.getByRole('button', { name: 'Appearance', exact: true })).toBeVisible();
  for (const name of ['Users', 'Group policies', 'General']) {
    await expect(main.getByRole('button', { name, exact: true })).toHaveCount(0);
  }
  await expect(main.getByRole('button', { name: 'API Keys', exact: true })).toHaveCount(
    canManageKeys ? 1 : 0,
  );
}

test.describe('viewer', () => {
  test('can read containers and is refused a watch run', async ({ page }) => {
    await signIn(page, 'viewer', requireEnv('DD_QA_VIEWER_PASSWORD'));
    await checkPersonalSettings(page, false);

    const list = await callApi(page, 'GET', '/api/v1/containers?limit=5');
    expect(list.status).toBe(200);

    await page.goto('/containers');
    await expect(page.locator('main')).toBeVisible();
    await expect(page).toHaveURL(/\/containers/);

    const watch = await callApi(page, 'POST', '/api/v1/containers/watch');
    expect(watch.status).toBe(403);
    expect(watch.body?.error).toBe(ROLE_DENIED);
  });
});

test.describe('operator', () => {
  test('can run a targeted watch and is refused the users API', async ({ page }) => {
    await signIn(page, 'operator', requireEnv('DD_QA_OPERATOR_PASSWORD'));
    await checkPersonalSettings(page, true);

    // A targeted watch (one registry lookup) keeps the test well inside the
    // default timeout; the body-less POST /containers/watch scans the whole
    // fleet and can take 45s on the QA stack.
    const list = await callApi(page, 'GET', '/api/v1/containers?limit=1');
    expect(list.status).toBe(200);
    const first = ((list.body?.data ?? []) as Array<{ id: string }>)[0];
    expect(first?.id).toBeTruthy();

    const watch = await callApi(
      page,
      'POST',
      `/api/v1/containers/${encodeURIComponent(first.id)}/watch`,
    );
    expect(watch.status).toBeGreaterThanOrEqual(200);
    expect(watch.status).toBeLessThan(300);

    const users = await callApi(page, 'GET', '/api/v1/users');
    expect(users.status).toBe(403);
    expect(users.body?.error).toBe(ROLE_DENIED);
  });
});

test.describe('admin', () => {
  test('can list users and cannot change an environment-managed account', async ({ page }) => {
    await signIn(page, 'admin', requireEnv('DD_QA_ADMIN_PASSWORD'));

    const users = await callApi(page, 'GET', '/api/v1/users');
    expect(users.status).toBe(200);
    const listed = (users.body?.data ?? []) as Array<{
      id: string;
      username: string;
      role: string;
    }>;
    const names = listed.map((user) => user.username);
    expect(names).toEqual(expect.arrayContaining(['admin', 'viewer', 'operator']));
    expect(listed.find((user) => user.username === 'viewer')?.role).toBe('viewer');
    expect(listed.find((user) => user.username === 'operator')?.role).toBe('operator');

    const own = listed.find((user) => user.username === 'admin');
    expect(own).toBeDefined();
    const patch = await callApi(page, 'PATCH', `/api/v1/users/${encodeURIComponent(own!.id)}`, {
      role: 'admin',
    });
    expect(patch.status).toBe(409);
    expect(patch.body?.details?.reason).toBe('managed-by-environment');
  });
});
