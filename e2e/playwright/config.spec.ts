import { expect, type Locator, type Page, test } from '@playwright/test';
import {
  clickSidebarNavItem,
  dismissAnnouncementBanners,
  ensureSidebarExpanded,
  registerServerAvailabilityCheck,
} from './helpers/test-helpers';

registerServerAvailabilityCheck(test);

async function ensureFilterInputVisible(page: Page, placeholder: string): Promise<Locator | null> {
  const input = page.getByPlaceholder(placeholder);
  if (await input.isVisible().catch(() => false)) {
    return input;
  }

  await dismissAnnouncementBanners(page);
  const toggleButtons = page.locator('main').getByRole('button', { name: 'Toggle filters' });
  const toggleCount = await toggleButtons.count();
  for (let index = 0; index < toggleCount; index += 1) {
    await toggleButtons.nth(index).click({ force: true });
    if (await input.isVisible().catch(() => false)) {
      return input;
    }
  }

  return null;
}

test.describe('Config and management views', () => {
  test('config tabs support URL deep-links', async ({ page }) => {
    await page.goto('/config?tab=appearance');
    await dismissAnnouncementBanners(page);
    await expect(page).toHaveURL(/\/config\?tab=appearance/);
    await expect(page.locator('main')).toContainText('Color Theme');

    await dismissAnnouncementBanners(page);
    await page.locator('main').getByRole('button', { name: 'Profile' }).click({ force: true });
    await expect(page).toHaveURL(/\/config\?tab=profile/);
    await expect(page.locator('main')).toContainText(
      /Active Sessions|Loading profile|Failed to load profile/i,
    );

    await dismissAnnouncementBanners(page);
    await page.locator('main').getByRole('button', { name: 'General' }).click({ force: true });
    await expect(page).toHaveURL(/\/config\?tab=general/);
  });

  test('settings tabs wrap on phones and cancelling editors discards the draft', async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/config?tab=general');
    await dismissAnnouncementBanners(page);
    const main = page.locator('main');
    const button = (name: string) => main.getByRole('button', { name, exact: true });
    await expect(button('General')).toHaveAttribute('aria-pressed', 'true');
    const bar = button('General').locator('..');
    await expect(bar.getByRole('button')).toHaveCount(6);
    await expect
      .poll(() => bar.evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBeLessThanOrEqual(1);
    await info.attach('settings-tabs-375', {
      body: await bar.screenshot({ animations: 'disabled' }),
      contentType: 'image/png',
    });

    for (const [name, tab, open, field] of [
      ['API Keys', 'apiKeys', button('Create Key'), main.getByPlaceholder('CI pipeline')],
      [
        'Group policies',
        'groupPolicies',
        main.getByTestId('group-policies-new'),
        main.getByTestId('group-policy-name'),
      ],
      ['Users', 'users', button('Create User'), main.getByTestId('user-form-username')],
    ] as const) {
      await button(name).click();
      await expect(page).toHaveURL(`/config?tab=${tab}`);
      await expect(button(name)).toHaveAttribute('aria-pressed', 'true');
      await expect(button('General')).toHaveAttribute('aria-pressed', 'false');
      await open.click();
      await field.fill('discarded-draft');
      await button('Cancel').click();
      await expect(field).toBeHidden();
      await open.click();
      await expect(field).toHaveValue('');
      await button('Cancel').click();
    }
  });

  test('switches between registries/triggers/watchers and preserves URL deep-link queries', async ({
    page,
  }) => {
    await page.goto('/registries');
    await dismissAnnouncementBanners(page);
    await ensureSidebarExpanded(page);

    await clickSidebarNavItem(page, 'Triggers');
    await expect(page).toHaveURL(/\/triggers(?:\?|$)/);

    await clickSidebarNavItem(page, 'Watchers');
    await expect(page).toHaveURL(/\/watchers(?:\?|$)/);

    await page.goto('/registries?q=ghcr');
    await expect(page).toHaveURL(/\/registries\?q=ghcr/);
    const registriesFilterInput = await ensureFilterInputVisible(page, 'Filter by name or type...');
    if (registriesFilterInput) {
      await expect(registriesFilterInput).toHaveValue('ghcr');
    }

    await page.goto('/triggers?q=slack');
    await expect(page).toHaveURL(/\/triggers\?q=slack/);
    const triggersFilterInput = await ensureFilterInputVisible(page, 'Filter by name...');
    if (triggersFilterInput) {
      await expect(triggersFilterInput).toHaveValue('slack');
    }

    await page.goto('/watchers?q=remote');
    await expect(page).toHaveURL(/\/watchers\?q=remote/);
    const watchersFilterInput = await ensureFilterInputVisible(page, 'Filter by name...');
    if (watchersFilterInput) {
      await expect(watchersFilterInput).toHaveValue('remote');
    }
  });
});
