import { expect, test } from '@playwright/test';
import { fetchIntercepted } from './helpers/route-fetch.mjs';
import {
  dismissAnnouncementBanners,
  registerServerAvailabilityCheck,
} from './helpers/test-helpers';

registerServerAvailabilityCheck(test);

test('migration notices leave both header menus usable on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 850 });
  await page.route('**/api/v1/server', async (route) => {
    const response = await fetchIntercepted(route);
    const server = await response.json();
    await route.fulfill({
      response,
      json: {
        ...server,
        compatibility: {
          ...server.compatibility,
          legacyInputs: {
            total: 3,
            env: { total: 1, keys: ['DD_SECURITY_SCANNER=trivy'] },
            label: { total: 0, keys: [] },
            api: { total: 2, keys: ['/api/containers/* via homepage'] },
          },
          curlHealthcheckOverride: { detected: true, commandPreview: 'curl localhost/health' },
        },
      },
    });
  });
  await page.goto('/');
  await expect(page.getByTestId('scanner-deprecation-banner')).toBeVisible();
  await expect(page.getByTestId('legacy-config-deprecation-banner')).toHaveCount(0);
  await expect(page.getByTestId('legacy-api-path-deprecation-banner')).toBeVisible();
  await expect(page.getByTestId('curl-healthcheck-deprecation-banner')).toBeVisible();
  for (const selector of ['.notification-bell-wrapper', '.user-menu-wrapper']) {
    const trigger = page.locator(selector).locator('button[aria-expanded]').first();
    await trigger.click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    if (selector === '.notification-bell-wrapper') {
      await expect(page.locator('[data-test="notification-dropdown"]')).toBeInViewport({
        ratio: 1,
      });
    }
    await page.keyboard.press('Escape');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(trigger).toBeFocused();
  }
  await dismissAnnouncementBanners(page);
  await expect(page.locator('[data-testid$="-deprecation-banner"]')).toHaveCount(0);
});

test('notification switches fit their column with a detail panel open', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 850 });
  await page.goto('/notifications');
  const row = page.locator('main table tbody tr').first();
  const toggle = row.getByRole('switch');
  await expect(toggle).toBeInViewport({ ratio: 1 });
  await row.locator('td').nth(1).click();
  await expect(page.locator('main aside[role=dialog]')).toBeVisible();
  await expect(toggle).toBeInViewport({ ratio: 1 });
});
