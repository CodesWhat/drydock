import { expect, horizontalOverflow, test, waitForHydration } from "./fixtures";

type Page = import("@playwright/test").Page;

const PHONE = { width: 390, height: 844 };
const START = "/docs/v1.9/quickstart";

const trigger = (page: Page) => page.getByRole("button", { name: "Docs pages" });
const drawer = (page: Page) => page.locator("#nd-sidebar-mobile");
const closeButton = (page: Page) => drawer(page).getByRole("button", { name: "Close Sidebar" });
const versionPicker = (page: Page) => drawer(page).getByRole("button", { name: /v1\.9/ });

async function openDrawer(page: Page) {
  await trigger(page).click();
  await expect(drawer(page)).toBeVisible();
  await expect(closeButton(page)).toBeFocused();
}

/** True when the element is what a tap at its centre would actually hit. */
function isOnTop(locator: import("@playwright/test").Locator) {
  return locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return element.contains(hit);
  });
}

test.describe("on a phone", () => {
  test.use({ viewport: PHONE });

  test.beforeEach(async ({ page }) => {
    await page.goto(START);
    // The header's theme button is not rendered in docs, so wait on the drawer
    // instead: it only mounts once React knows the viewport is narrow.
    await expect(page.locator("#nd-sidebar-mobile")).toBeAttached();
  });

  test("the Docs pages button is a 44px target that opens the drawer", async ({ page }) => {
    await expect(trigger(page)).toBeVisible();
    await expect(trigger(page)).toHaveText("Docs pages");
    await expect(trigger(page)).toHaveAttribute("aria-expanded", "false");
    await expect(trigger(page)).toHaveAttribute("aria-controls", "nd-sidebar-mobile");
    expect((await trigger(page).boundingBox())?.height).toBeGreaterThanOrEqual(44);

    await openDrawer(page);
    await expect(trigger(page)).toHaveAttribute("aria-expanded", "true");
    await expect(versionPicker(page)).toBeVisible();
    await expect(drawer(page).getByRole("link", { name: "Quick Start" })).toBeVisible();
    await expect(drawer(page).locator(".website-themes > summary > span")).toBeVisible();
    // Nothing from the sticky site header may cover the close button.
    await expect.poll(() => isOnTop(closeButton(page))).toBe(true);
  });

  test("Escape closes the drawer and returns focus", async ({ page }) => {
    await trigger(page).focus();
    await page.keyboard.press("Enter");
    await expect(closeButton(page)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(drawer(page)).toBeHidden();
    await expect(trigger(page)).toBeFocused();
    await expect(trigger(page)).toHaveAttribute("aria-expanded", "false");
  });

  test("the close button and the overlay close the drawer", async ({ page }) => {
    await openDrawer(page);
    await closeButton(page).click();
    await expect(drawer(page)).toBeHidden();
    await expect(trigger(page)).toBeFocused();

    await openDrawer(page);
    // The drawer is on the right; the left edge is overlay.
    await page.mouse.click(15, 400);
    await expect(drawer(page)).toBeHidden();
    await expect(trigger(page)).toBeFocused();
  });

  test("choosing another page navigates and closes the drawer", async ({ page }) => {
    await openDrawer(page);
    await drawer(page).getByRole("link", { name: "Introduction" }).click();
    await expect(page).toHaveURL(/\/docs\/v1\.9$/);
    await expect(drawer(page)).toBeHidden();
  });

  test("choosing another version navigates and closes the drawer", async ({
    page,
    diagnostics,
  }) => {
    // WebKit occasionally reports this benign notice while the version popover closes.
    diagnostics.ignoreConsole(/ResizeObserver loop completed with undelivered notifications/);
    await openDrawer(page);
    await versionPicker(page).click();
    const other = page.getByRole("dialog").getByRole("link", { name: /v1\.8/ });
    await expect.poll(() => isOnTop(other)).toBe(true);
    await other.click();
    await expect(page).toHaveURL(/\/docs\/v1\.8/);
    await expect(drawer(page)).toBeHidden();
  });

  test("Escape in the site menu leaves the drawer closed", async ({ page }) => {
    const menu = page.locator("details.website-mobile-nav");
    await menu.locator("> summary").click();
    await page.keyboard.press("Escape");
    await expect(menu).not.toHaveAttribute("open", /.*/);
    await expect(menu.locator("> summary")).toBeFocused();
    await expect(drawer(page)).toBeHidden();
  });

  test("the bar stays below the site header and above the page contents bar", async ({ page }) => {
    await page.evaluate(() => window.scrollTo(0, 600));
    const header = (await page.locator(".website-header").boundingBox())!;
    const button = (await trigger(page).boundingBox())!;
    const contents = (await page.locator("[data-toc-popover]").boundingBox())!;
    expect(button.y).toBeGreaterThanOrEqual(header.y + header.height);
    expect(contents.y).toBeGreaterThanOrEqual(button.y + button.height);
    await expect.poll(() => isOnTop(trigger(page))).toBe(true);
  });

  test("a linked heading lands below the sticky bars", async ({ page }) => {
    const heading = page.locator("#nd-page .prose h2[id]").nth(1);
    const id = await heading.getAttribute("id");
    await page.goto(`${START}#${id}`);
    await expect(heading).toBeInViewport();
    const contents = (await page.locator("[data-toc-popover]").boundingBox())!;
    expect((await heading.boundingBox())!.y).toBeGreaterThanOrEqual(contents.y + contents.height);
  });
});

for (const width of [320, 390]) {
  test(`docs have no horizontal overflow at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(START);
    await expect(trigger(page)).toBeVisible();
    expect(await horizontalOverflow(page)).toBe(0);
  });
}

test("desktop keeps the sidebar and hides the Docs pages button", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(START);
  await expect(page.locator("#nd-sidebar")).toBeVisible();
  await expect(page.locator("#nd-sidebar-mobile")).toHaveCount(0);
  await expect(page.getByText("Docs pages", { exact: true })).toBeHidden();
  await waitForHydration(page);
});
