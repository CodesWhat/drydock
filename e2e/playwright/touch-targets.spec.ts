import { expect, type Page, test } from '@playwright/test';
import type { ApprovalRecord } from '../../ui/src/services/approval';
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

async function expectSingleLineTitle(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.locator('[data-test="topbar-title"]').evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return range.getClientRects().length;
      }),
    )
    .toBe(1);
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
  test('dashboard title fits and closing search returns focus to the menu', async ({
    page,
  }, info) => {
    await page.goto('/');
    await dismissAnnouncementBanners(page);
    await expect(page.locator('main')).toContainText('Updates Available', { timeout: 30_000 });
    const title = page.locator('[data-test="topbar-title"]');
    await expect(title).toHaveText('Dashboard');
    await page.evaluate(() => document.fonts.ready);
    for (const [width, height] of [
      [1280, 960],
      [768, 960],
      [375, 812],
      [320, 568],
    ]) {
      await page.setViewportSize({ width, height });
      await expectNoHorizontalOverflow(page);
      await expectSingleLineTitle(page);
      await info.attach(`dashboard-${width}`, {
        body: await page.screenshot({ animations: 'disabled' }),
        contentType: 'image/png',
      });
    }
    const menu = page.getByRole('button', { name: 'Open menu', exact: true });
    await menu.click();
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    const search = page.getByRole('dialog', { name: 'Search' });
    const field = search.getByRole('textbox');
    await expect(field).toBeFocused();
    await field.fill('Containers');
    await expect(search).toBeInViewport({ ratio: 1 });
    await field.press('Escape');
    await expect(search).toBeHidden();
    await expect(menu).toBeFocused();
  });

  test('inventory fits narrow and zoomed layouts with 44 px targets', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 960 });
    await page.goto('/containers');
    await dismissAnnouncementBanners(page);

    const inventory = page.locator('[data-test="containers-grouped-views"]');
    const cards = inventory.locator('[data-test="dd-card"]:visible');
    const rows = inventory.locator('tr:has([data-test="container-name-cell"]):visible');
    await expect(cards.or(rows).first()).toBeVisible({ timeout: 30_000 });

    for (const [label, width, height] of [
      ['1280 × 960 at 200% zoom, equivalent CSS viewport', 640, 480],
      ['1280 × 960 at 400% zoom, equivalent CSS viewport', 320, 240],
      ['320 px phone', 320, 812],
      ['375 px phone', 375, 812],
      ['430 px phone', 430, 812],
    ] as const) {
      await test.step(label, async () => {
        await page.setViewportSize({ width, height });
        await expect(cards.first()).toBeVisible();
        await expect(rows).toHaveCount(0);
        await expectNoHorizontalOverflow(page);
        await expectSmallButtonsReachTouchHeight(page);

        await expectSingleLineTitle(page);
        const scroll = inventory.locator('.dd-data-table-scroll');
        expect(await scroll.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
        const overflow = await cards.evaluateAll((elements) =>
          elements.flatMap((card, index) => {
            const { left, right } = card.getBoundingClientRect();
            return left < 0 || right > window.innerWidth || card.scrollWidth > card.clientWidth
              ? [
                  {
                    index,
                    left,
                    right,
                    contentWidth: card.scrollWidth,
                    innerWidth: card.clientWidth,
                  },
                ]
              : [];
          }),
        );
        expect(overflow, 'Inventory cards and their contents fit horizontally').toEqual([]);
      });
    }
    if (await cards.first().getByText('Actions disabled', { exact: true }).isVisible()) return;
    const selection = cards.first().locator('[data-test="container-select"]');
    const label = cards.first().locator('label:has([data-test="container-select"])');
    await expect(label).toBeVisible();
    const box = await label.boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(44);
    expect(box?.height).toBeGreaterThanOrEqual(44);
    await label.click({ position: { x: 5, y: 5 } });
    await expect(selection).toBeChecked();
    await selection.uncheck();
  });

  test('approval actions fit phone cards and release notes can be opened', async ({ page }) => {
    const createdAt = new Date();
    const approval: ApprovalRecord = {
      schemaVersion: 1,
      id: 'apr-redis',
      containerId: 'redis',
      containerIdentityKey: 'local.redis',
      containerName: 'Redis',
      watcher: 'local',
      image: 'redis',
      fromRef: 'redis:7.4.0',
      toRef: 'redis:7.4.1',
      candidateRef: 'redis:7.4.1',
      updateKind: 'tag',
      semverDiff: 'patch',
      createdAt: createdAt.toISOString(),
      createdAtMs: createdAt.getTime(),
      decision: 'pending',
    };
    await page.route(/\/api\/v1\/approvals(?:\?.*)?$/, (route) =>
      route.fulfill({
        json: { data: [approval], total: 1, limit: 50, offset: 0, hasMore: false },
      }),
    );
    await page.route('**/api/v1/approvals/summary', (route) =>
      route.fulfill({ json: { pending: 1, deferred: 0, decidedToday: 0 } }),
    );
    await page.route('**/api/v1/approvals/apr-redis', (route) =>
      route.fulfill({ json: { approval, holdReasons: [] } }),
    );
    await page.route('**/api/v1/containers/redis/release-notes', (route) =>
      route.fulfill({ json: { title: 'Redis 7.4.1', body: 'Patch release.' } }),
    );

    await page.goto('/approvals');
    await dismissAnnouncementBanners(page);
    await page.evaluate(() => document.fonts.ready);
    const actions = page.locator('[data-test="dd-card-actions"]');
    const controls = actions.locator('button, select');
    const notes = actions.getByTestId('approval-expand-toggle');

    for (const [width, height] of [
      [320, 568],
      [375, 812],
      [430, 932],
    ]) {
      await page.setViewportSize({ width, height });
      await expect(controls).toHaveCount(5);
      await expect
        .poll(() =>
          actions.evaluate((footer) => {
            const { left, right } = footer.getBoundingClientRect();
            return [...footer.querySelectorAll('button, select')].every((control) => {
              const box = control.getBoundingClientRect();
              return box.left >= left && box.right <= right && box.height >= 44;
            });
          }),
        )
        .toBe(true);
      await expectNoHorizontalOverflow(page);
      await notes.click();
      await expect(page.getByTestId('approval-release-notes')).toContainText('Redis 7.4.1');
      await notes.click();
      await expect(page.getByTestId('approval-release-notes')).toBeHidden();
    }
  });

  test('edge agent key panel keeps the heading clear of its actions on phones', async ({
    page,
  }) => {
    await page.route('**/api/v1/portwing/keys', (route) => route.fulfill({ json: [] }));
    await page.goto('/agents');
    await dismissAnnouncementBanners(page);
    await page.getByTestId('edge-keys-toggle').click();
    const panel = page.getByTestId('edge-keys-panel');
    await expect(panel.getByText('No edge agent keys registered')).toBeVisible();
    const heading = panel.getByRole('heading', { name: 'Edge agent keys' });
    await expect(heading).toBeVisible();
    const buttons = [
      panel.getByRole('button', { name: 'Show agent snippet' }),
      panel.getByRole('button', { name: 'Register key' }),
    ];
    await page.evaluate(() => document.fonts.ready);

    for (const [width, height] of [
      [320, 568],
      [375, 812],
    ]) {
      await page.setViewportSize({ width, height });
      await expectNoHorizontalOverflow(page);
      const titleLines = await heading.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return [...range.getClientRects()].map(({ left, right, top, bottom }) => ({
          left,
          right,
          top,
          bottom,
        }));
      });
      expect(titleLines.length).toBeGreaterThan(0);
      const bounds = await panel.boundingBox();
      expect(bounds).not.toBeNull();
      for (const button of buttons) {
        const box = await button.boundingBox();
        expect(box).not.toBeNull();
        if (!box || !bounds) throw new Error('Key panel or action has no bounds');
        expect(box.x).toBeGreaterThanOrEqual(bounds.x);
        expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width);
        for (const line of titleLines) {
          expect(
            box.x >= line.right ||
              box.x + box.width <= line.left ||
              box.y >= line.bottom ||
              box.y + box.height <= line.top,
          ).toBe(true);
        }
      }
    }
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
