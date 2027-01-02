import { expect, test } from "./fixtures";

test("shows the latest changelog and links to the older release lines", async ({ page }) => {
  await page.goto("/docs/changelog");
  await expect(page).toHaveURL(/\/docs\/v\d+\.\d+\/changelog$/);
  await expect(page.getByRole("heading", { level: 2, name: "Unreleased" })).toBeVisible();
  await expect(page.locator('[id="190---2026-12-27"]')).toHaveCount(0);

  await page.getByRole("link", { name: "v1.9", exact: true }).click();
  await expect(page).toHaveURL(/\/changelog\/v1\.9$/);
  await expect(page.locator('[id="190---2026-12-27"]')).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to the changelog" })).toBeVisible();
});

test("preserves an old release fragment and its query string", async ({ page }) => {
  await page.goto("/docs/changelog?ref=release#190---2026-12-27");
  await expect(page).toHaveURL(/\/changelog\/v1\.9\?ref=release#190---2026-12-27$/);
  await expect(page.locator('[id="190---2026-12-27"]')).toBeInViewport();
});
