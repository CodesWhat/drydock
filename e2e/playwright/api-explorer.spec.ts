import { expect, type Page, test } from '@playwright/test';
import {
  dismissAnnouncementBanners,
  registerServerAvailabilityCheck,
} from './helpers/test-helpers';

registerServerAvailabilityCheck(test);

const CSP_VIOLATION = /content security policy|refused to (apply|load|execute|connect|run)/i;

// Specs here have no shared console collector, so this one gathers its own. A CSP
// violation is logged as a console error, so a view that needs an inline script,
// an inline style the policy blocks, or an external fetch shows up here.
function collectCspErrors(page: Page): string[] {
  const violations: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error' && CSP_VIOLATION.test(message.text())) {
      violations.push(message.text());
    }
  });
  page.on('pageerror', (error) => {
    if (CSP_VIOLATION.test(error.message)) {
      violations.push(error.message);
    }
  });
  return violations;
}

async function openExplorer(page: Page): Promise<void> {
  await page.goto('/api-explorer');
  await dismissAnnouncementBanners(page);
  await expect(page.getByTestId('api-explorer-search')).toBeVisible({ timeout: 30_000 });
}

test.describe('API explorer', () => {
  test('lists the operations from the served OpenAPI document', async ({ page }) => {
    const cspErrors = collectCspErrors(page);
    await openExplorer(page);

    const items = page.getByTestId('api-operation-item');
    await expect(items.first()).toBeVisible();
    expect(await items.count()).toBeGreaterThan(10);
    await expect(page.getByTestId('api-operation-group').first().locator('h3')).toBeVisible();
    await expect(page.getByTestId('api-explorer-count')).toContainText('operations');

    expect(cspErrors).toEqual([]);
  });

  test('search narrows the list by operation id and path', async ({ page }) => {
    await openExplorer(page);
    const items = page.getByTestId('api-operation-item');
    await expect(items.first()).toBeVisible();
    const before = await items.count();

    await page.getByTestId('api-explorer-search').fill('getAppInfo');
    await expect(items).toHaveCount(1);
    await expect(items.first()).toHaveAttribute('data-operation-key', 'GET /api/v1/app');

    await page.getByTestId('api-explorer-search').fill('no-such-operation-anywhere');
    await expect(items).toHaveCount(0);

    await page.getByTestId('api-explorer-search').fill('');
    await expect(items).toHaveCount(before);
  });

  test('shows an operation and runs a GET try-it that returns 200', async ({ page }) => {
    const cspErrors = collectCspErrors(page);
    await openExplorer(page);

    await page.getByTestId('api-explorer-search').fill('getAppInfo');
    await page.getByTestId('api-operation-item').first().click();

    await expect(page.getByTestId('operation-path')).toHaveText('/api/v1/app');
    await expect(page.getByTestId('operation-responses')).toContainText('401');
    await expect(page.getByTestId('curl-command')).toContainText('Authorization: Bearer ddk_');
    await expect(page.getByTestId('curl-command')).toContainText('/api/v1/app');

    await page.getByTestId('try-it-send').click();
    await expect(page.getByTestId('try-it-status')).toContainText('200');
    await expect(page.getByTestId('try-it-body')).toContainText('version');

    expect(cspErrors).toEqual([]);
  });

  test('shows the ErrorResponse code values on an error response', async ({ page }) => {
    await openExplorer(page);

    await page.getByTestId('api-explorer-search').fill('getAppInfo');
    await page.getByTestId('api-operation-item').first().click();

    const errorResponse = page
      .getByTestId('operation-response')
      .filter({ has: page.getByTestId('response-status').filter({ hasText: '401' }) });
    await expect(errorResponse.getByTestId('schema-enum')).toContainText('unauthorized');
  });

  test('offers no try-it on a POST operation', async ({ page }) => {
    await openExplorer(page);

    const post = page
      .locator('[data-testid="api-operation-item"][data-operation-key^="POST "]')
      .first();
    await post.click();

    await expect(page.getByTestId('operation-method')).toHaveText('POST');
    await expect(page.getByTestId('operation-curl')).toBeVisible();
    await expect(page.getByTestId('api-try-it')).toHaveCount(0);
    await expect(page.getByTestId('try-it-send')).toHaveCount(0);
  });
});
