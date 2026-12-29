import { expect, type Page, test } from '@playwright/test';
import {
  dismissAnnouncementBanners,
  registerServerAvailabilityCheck,
} from './helpers/test-helpers';

registerServerAvailabilityCheck(test);

const view = (page: Page) => page.locator('[data-test="network-topology"]');
const containerNodes = (page: Page) => view(page).locator('[data-test="container-node"]');
const networkNodes = (page: Page) => view(page).locator('[data-test="network-node"]');
const detailPanel = (page: Page) => page.locator('[data-test="container-side-detail"]');

async function openNetworkView(page: Page): Promise<void> {
  await page.goto('/containers?view=network');
  await dismissAnnouncementBanners(page);
  await expect(containerNodes(page).first()).toBeVisible({ timeout: 30_000 });
}

test.describe('Containers network view', () => {
  test('switches from the list and keeps the view across a reload', async ({ page }) => {
    await page.goto('/containers');
    await dismissAnnouncementBanners(page);
    await page.locator('[data-test="show-network"]').click();
    await expect(page).toHaveURL(/view=network/);
    await expect(containerNodes(page).first()).toBeVisible({ timeout: 30_000 });

    await page.reload();
    await expect(containerNodes(page).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-test="show-network"]')).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    await page.goBack();
    await expect(view(page)).toHaveCount(0);
  });

  test('filters by a network picked from the diagram', async ({ page }) => {
    await openNetworkView(page);
    const network = networkNodes(page)
      .filter({ hasNotText: /Host network|Default bridge/ })
      .first();
    const name = (await network.locator('.topology-name').textContent())?.trim();
    await network.click();
    await expect(network).toHaveAttribute('aria-pressed', 'true');
    await network.locator('..').locator('[data-test="filter-network"]').click();

    await expect.poll(() => new URL(page.url()).searchParams.get('filterNetwork')).toBe(name);
    await expect(networkNodes(page).filter({ hasText: name })).toBeVisible();
  });

  test('opens the detail panel from a container node', async ({ page }) => {
    await openNetworkView(page);
    const node = containerNodes(page).first();
    await node.click();

    await expect(detailPanel(page)).toBeVisible({ timeout: 15_000 });
    await expect(node).toHaveAttribute('aria-current', 'true');
  });

  test('works from the keyboard and returns focus when the panel closes', async ({ page }) => {
    await openNetworkView(page);
    const node = containerNodes(page).first();
    await node.focus();
    await page.keyboard.press('Enter');
    await expect(detailPanel(page)).toBeVisible({ timeout: 15_000 });

    await page.keyboard.press('Escape');
    await expect(detailPanel(page)).toBeHidden();
    await expect(node).toBeFocused();
  });
});
