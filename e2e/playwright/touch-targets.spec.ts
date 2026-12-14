import { expect, type Page, test } from '@playwright/test';
import {
  dismissAnnouncementBanners,
  registerServerAvailabilityCheck,
} from './helpers/test-helpers';

registerServerAvailabilityCheck(test);

// DR-94: AppButton xs/compact/sm reach 44 px below the md breakpoint (768 px).
test.use({ viewport: { width: 375, height: 812 } });

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth);
}

// Buttons that carry the small AppButton text-size classes (min-h-11 below md).
async function expectSmallButtonsReachTouchHeight(page: Page): Promise<void> {
  const heights = await page
    .locator('button.min-h-11:visible')
    .evaluateAll((buttons) => buttons.map((b) => b.getBoundingClientRect().height));
  expect(heights.length).toBeGreaterThan(0);
  for (const height of heights) {
    expect(height).toBeGreaterThanOrEqual(44);
  }
}

test.describe('Phone-width touch targets', () => {
  test('containers list has no horizontal overflow and small buttons are 44 px', async ({
    page,
  }) => {
    await page.goto('/containers');
    await dismissAnnouncementBanners(page);
    await expect(page.locator('main')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('button.min-h-11:visible').first()).toBeVisible({
      timeout: 30_000,
    });

    await expectNoHorizontalOverflow(page);
    await expectSmallButtonsReachTouchHeight(page);
  });

  test('dashboard has no horizontal overflow and small buttons are 44 px', async ({ page }) => {
    await page.goto('/');
    await dismissAnnouncementBanners(page);
    await expect(page.locator('main')).toContainText('Updates Available', { timeout: 30_000 });
    await expect(page.locator('button.min-h-11:visible').first()).toBeVisible({
      timeout: 30_000,
    });

    await expectNoHorizontalOverflow(page);
    await expectSmallButtonsReachTouchHeight(page);
  });
});
