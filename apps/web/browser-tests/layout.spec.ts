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

test("WUD migration instructions fit at 320px and the comparison table scrolls", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const response = await page.goto("/compare/wud");
  expect(response?.ok()).toBe(true);
  await waitForHydration(page);
  expect(await horizontalOverflow(page)).toBe(0);
  const comparison = page.getByRole("region", { name: "Detailed feature comparison" });
  expect(
    await comparison.evaluate((element) => {
      element.scrollLeft = element.scrollWidth;
      return element.scrollLeft;
    }),
  ).toBeGreaterThan(0);
});

test("404 has no horizontal overflow at 375px", async ({ page, diagnostics }) => {
  // The browser logs the 404 document itself as a failed resource.
  diagnostics.ignoreConsole(/status of 404/);
  const response = await page.goto("/this-page-does-not-exist");
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await waitForHydration(page);
  expect(await horizontalOverflow(page)).toBe(0);
});

const narrowDocsPages = [
  "configuration/registries",
  "configuration/registries/ecr",
  "configuration/registries/ghcr",
  "deprecations",
];

for (const path of narrowDocsPages) {
  test(`v1.8 docs ${path} wraps prose at 320px`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    const response = await page.goto(`/docs/v1.8/${path}`);
    expect(response?.ok()).toBe(true);
    await page.evaluate(() => document.fonts.ready);
    const prose = page.locator("#nd-page .prose");
    await expect(prose).toBeVisible();
    await expect
      .poll(() => prose.evaluate((element) => element.scrollWidth - element.clientWidth))
      .toBe(0);
    expect(await horizontalOverflow(page)).toBe(0);
  });
}

test("docs tables and code blocks scroll within the 320px page", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/docs/v1.8/configuration/registries/ghcr");
  const prose = page.locator("#nd-page .prose");
  // The focusable box around a table scrolls it, not the table itself.
  const table = prose.locator("[data-table-scroll]").first();
  await expect(table).toHaveAttribute("tabindex", "0");
  await expect(table).toHaveAccessibleName("Table");
  for (const scroller of [table, prose.locator(".overflow-auto:has(pre)").first()]) {
    expect(
      await scroller.evaluate((element) => {
        element.scrollLeft = element.scrollWidth;
        return element.scrollLeft;
      }),
    ).toBeGreaterThan(0);
  }
});

test("ECR heading preserves its IAM link and an independent permalink", async ({ page }) => {
  const response = await page.goto("/docs/v1.8/configuration/registries/ecr");
  expect(response?.ok()).toBe(true);
  const id = "1-go-to-the-iam-service-from-your-aws-console-and-create-a-new-user";
  const heading = page.locator(`h3[id="${id}"]`);
  const iamLink = heading.getByRole("link", {
    name: "Go to the IAM Service from your AWS Console",
  });
  await expect(iamLink).toHaveAttribute("href", "https://console.aws.amazon.com/iam");
  expect(await iamLink.evaluate((element) => element.parentElement?.closest("a"))).toBeNull();
  await expect(page.locator('a[href="https://console.aws.amazon.com/iam"]')).toHaveCount(1);
  const permalink = heading.getByRole("link", { name: "Link to this heading" });
  await expect(permalink).toHaveAttribute("href", `#${id}`);
  await expect(page.getByRole("heading", { name: "Variables" }).getByRole("link")).toHaveAttribute(
    "href",
    "#variables",
  );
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
