import { expect, horizontalOverflow, test, waitForHydration } from "./fixtures";

test.use({ viewport: { width: 375, height: 812 } });

const pages = [
  ["home", "/"],
  ["compare", "/compare"],
  ["compare subpage", "/compare/watchtower"],
  ["docs", "/docs"],
  ["security", "/security"],
] as const;

for (const [name, path] of pages) {
  test(`${name} has no horizontal overflow at 375px`, async ({ page }) => {
    const response = await page.goto(path);
    expect(response?.ok()).toBe(true);
    await page.waitForLoadState("load");
    expect(await horizontalOverflow(page)).toBe(0);
  });
}

test("404 has no horizontal overflow at 375px", async ({ page, diagnostics }) => {
  // The browser logs the 404 document itself as a failed resource.
  diagnostics.ignoreConsole(/status of 404/);
  const response = await page.goto("/this-page-does-not-exist");
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await waitForHydration(page);
  expect(await horizontalOverflow(page)).toBe(0);
});

test("mobile whale aligns with the headline and docks on scroll", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  await waitForHydration(page);
  const whale = page.locator(".website-hero-mascot img");
  const logo = page.locator(".website-header .website-brand img");
  await expect(logo).toHaveCSS("opacity", "0");
  const start = await whale.boundingBox();
  const title = await page.locator("h1").boundingBox();
  expect(start).toBeTruthy();
  expect(title).toBeTruthy();
  expect(Math.abs(start!.x - title!.x)).toBeLessThan(2);
  await page.evaluate(() => window.scrollTo(0, 500));
  await expect(whale).toBeHidden();
  await expect(logo).toHaveCSS("opacity", "1");
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(whale).toBeVisible();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(logo).toHaveCSS("opacity", "1");
  await page.evaluate(() => window.scrollTo(0, 60));
  await expect(whale).toHaveCSS("transform", "none");
  await expect(whale).toBeVisible();
});
