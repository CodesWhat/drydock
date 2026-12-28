import { expect, test } from '@playwright/test';
import {
  dismissAnnouncementBanners,
  registerServerAvailabilityCheck,
} from './helpers/test-helpers';

registerServerAvailabilityCheck(test);

// Mirrors TERMINAL_CONTAINER_UPDATE_OPERATION_STATUSES from
// app/model/container-update-operation.ts. e2e is a separate npm workspace
// with no cross-package import path to app source, so the vocabulary is
// duplicated here rather than imported.
const TERMINAL_UPDATE_OPERATION_STATUSES = new Set([
  'succeeded',
  'rolled-back',
  'failed',
  'expired',
  'skipped-dependency',
]);

test.describe('Dashboard', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await dismissAnnouncementBanners(page);
    await expect(page.locator('main')).toContainText('Updates available', { timeout: 30_000 });
  });

  test('stat cards render labels and numeric values', async ({ page }) => {
    const statLabels = ['Registries', 'Containers', 'Updates available', 'Security issues'];

    for (const label of statLabels) {
      const card = page.locator('.stat-card').filter({ hasText: label }).first();
      await expect(card).toBeVisible();
      await expect(card).toContainText(/\d+/);
    }
  });

  test('critical dashboard widgets are present', async ({ page }) => {
    const requiredSections = [
      'Updates Available widget',
      'Updates by size',
      'Hosts',
      'Security overview',
    ];

    for (const section of requiredSections) {
      await expect(page.locator(`main [aria-label="${section}"]`)).toBeVisible();
    }
  });

  test('update actions stay aligned as the list scrolls', async ({ page }) => {
    const widget = page.locator('[data-widget-id="recent-updates"]');
    const scrollContainer = widget.locator('.dd-scroll-stable');
    const firstAction = widget.locator('[data-test="dashboard-update-btn"]').first();
    await expect(scrollContainer).toBeVisible();
    await expect(firstAction).toBeVisible();

    const before = await firstAction.boundingBox();
    await scrollContainer.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect.poll(() => scrollContainer.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    const after = await firstAction.boundingBox();

    expect(Math.abs(before!.x - after!.x)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(before!.width - after!.width)).toBeLessThanOrEqual(0.5);
  });

  test('pairs summary cards and keeps widget controls usable on a phone', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    const approvals = page.locator('[data-widget-id="stat-approvals"] .stat-card');
    const updates = page.locator('[data-widget-id="stat-updates"] .stat-card');

    await expect
      .poll(async () =>
        Math.abs((await approvals.boundingBox())!.y - (await updates.boundingBox())!.y),
      )
      .toBeLessThanOrEqual(0.5);
    expect((await approvals.boundingBox())!.x).toBeLessThan((await updates.boundingBox())!.x);
    expect(await updates.evaluate((card) => card.scrollHeight - card.clientHeight)).toBe(0);

    const viewAll = page
      .locator('[data-widget-id="recent-updates"]')
      .getByRole('button', { name: 'View all', exact: true });
    await expect(viewAll).toBeVisible();
    expect((await viewAll.boundingBox())!.width).toBeGreaterThanOrEqual(44);
    expect((await viewAll.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expect(viewAll.getByText('View all', { exact: true })).toBeHidden();
  });

  test('dashboard updates start in place without leaving the dashboard', async ({ page }) => {
    // Extends the default 60s test timeout: beyond the in-place UI assertions,
    // this test now polls the backend until the triggered update operation
    // reaches a terminal state, which involves a real image pull + container
    // recreate against the QA stack (issue #763).
    //
    // 200s, not 90s: the operation walks queued -> pulling -> prepare ->
    // ... -> health-gate -> succeeded (the security scan/SBOM phases are
    // skipped here since qa-compose.yml leaves DD_SECURITY_SCANNER unset),
    // and a container with a Docker HEALTHCHECK goes through
    // waitForContainerHealthy(), whose own budget is
    // NON_SELF_UPDATE_HEALTH_TIMEOUT_MS = 120_000ms
    // (app/triggers/providers/docker/Docker.ts). The old 90s test timeout
    // (60s poll + 15s in-flight wait) was already tighter than that single
    // phase's allowed budget, so it raced the app's own state machine under
    // CI load rather than a fixed image-pull duration (issue #832).
    test.setTimeout(200_000);

    const widget = page.locator('[aria-label="Updates Available widget"]');
    const updateButtons = widget.locator('[data-test="dashboard-update-btn"]');

    await expect(updateButtons.first()).toBeVisible();

    const buttonCountBefore = await updateButtons.count();
    const targetButton = updateButtons.first();
    const targetRow = targetButton.locator('xpath=ancestor::li[1]');
    const targetName = (
      await targetRow.locator('[data-test="dashboard-update-name"]').textContent()
    )?.trim();

    expect(targetName).toBeTruthy();

    const updateAcceptedResponse = page.waitForResponse((response) => {
      return (
        response.request().method() === 'POST' &&
        /\/api\/v1\/containers\/[^/]+\/update$/.test(response.url()) &&
        response.status() === 202
      );
    });

    await targetButton.click();

    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(`Update ${targetName} now?`);
    await dialog.getByRole('button', { name: 'Update', exact: true }).click();

    const updateAccepted = await updateAcceptedResponse;
    const { operationId } = (await updateAccepted.json()) as { operationId?: string };
    expect(operationId, 'update-accepted response should include an operationId').toBeTruthy();

    await expect(page).toHaveURL(/\/$/);

    let sawInFlightState = false;
    let buttonCountAfter = buttonCountBefore;
    const deadline = Date.now() + 15_000;

    while (Date.now() < deadline) {
      const widgetText = await widget.innerText();
      buttonCountAfter = await updateButtons.count();
      if (/Updating|Queued/i.test(widgetText)) {
        sawInFlightState = true;
        break;
      }
      if (buttonCountAfter < buttonCountBefore) {
        break;
      }
      await page.waitForTimeout(500);
    }

    expect(sawInFlightState || buttonCountAfter < buttonCountBefore).toBeTruthy();

    // The assertions above only prove the update *fired* — an operation that
    // errors out after dispatch still looks green there. Poll the operation
    // status API (the same signal the dashboard/audit views read) until it
    // reaches a terminal state, then require the terminal state to be the
    // success state specifically, so a silently-failing dispatch fails loud.
    let lastOperation: { phase?: string; status?: string } = {};

    await expect
      .poll(
        async () => {
          const response = await page.request.get(`/api/v1/update-operations/${operationId}`);
          if (!response.ok()) {
            return false;
          }
          lastOperation = await response.json();
          return TERMINAL_UPDATE_OPERATION_STATUSES.has(lastOperation.status ?? '');
        },
        {
          message: `update operation ${operationId} should reach a terminal status`,
          // Must clear the app's own health-gate budget (120_000ms, see
          // test.setTimeout comment above) plus room for pull/scan/hook
          // phases ahead of it, or this poll times out before the operation
          // it's watching is even allowed to fail.
          timeout: 150_000,
        },
      )
      .toBe(true);

    expect(
      lastOperation.status,
      `update operation ${operationId} finished in a terminal but non-success state (phase=${lastOperation.phase})`,
    ).toBe('succeeded');
  });
});
