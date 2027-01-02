import { expect, test } from '@playwright/test';
import { registerServerAvailabilityCheck } from './helpers/test-helpers';

registerServerAvailabilityCheck(test);

test.describe('Security view', () => {
  test('CVE breakdown renders and SBOM controls follow the runtime setting', async ({ page }) => {
    const runtime = page.waitForResponse((response) =>
      response.url().endsWith('/api/v1/server/security/runtime'),
    );
    const sbomRequests: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.endsWith('/sbom')) sbomRequests.push(request.url());
    });
    await page.goto('/security');
    await expect(page.locator('main')).toContainText('Scan now', { timeout: 30_000 });
    const response = await runtime;
    expect(response.ok()).toBe(true);
    const { sbom } = await response.json();
    const breakdownLabels = ['Critical', 'High', 'Medium', 'Low'];
    for (const label of breakdownLabels) {
      await expect(page.locator('main')).toContainText(label);
    }

    await page.getByRole('button', { name: 'Table view' }).click();

    const rows = page.locator('tbody tr');
    const rowCount = await rows.count();
    test.skip(rowCount === 0, 'No security rows available in this run');

    await rows.first().click();
    await expect(page.getByRole('button', { name: 'Download report' })).toBeVisible();
    const download = page.getByRole('button', { name: 'Download', exact: true });
    if (sbom.enabled) {
      await expect(download).toBeVisible();
    } else {
      await expect(download).toHaveCount(0);
      expect(sbomRequests).toEqual([]);
    }
  });
});
