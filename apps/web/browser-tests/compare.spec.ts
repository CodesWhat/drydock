import { expect, horizontalOverflow, test } from "./fixtures";

test.use({ viewport: { width: 390, height: 844 } });

const tools = [
  ["arcane", "Arcane"],
  ["diun", "Diun"],
  ["dockge", "Dockge"],
  ["dockhand", "Dockhand"],
  ["dozzle", "Dozzle"],
  ["komodo", "Komodo"],
  ["ouroboros", "Ouroboros"],
  ["portainer", "Portainer"],
  ["watchtower", "Watchtower"],
  ["wud", "WUD"],
] as const;

for (const [slug, name] of tools) {
  test(`${slug} shows both products side by side on a phone`, async ({ page }) => {
    await page.goto(`/compare/${slug}`);
    const table = page.getByRole("region", { name: "Detailed feature comparison" });
    const competitor = table.getByRole("columnheader", { name, exact: true });
    const drydock = table.getByRole("columnheader", { name: "Drydock", exact: true });
    const [left, right] = [await competitor.boundingBox(), await drydock.boundingBox()];

    expect(Math.abs(left!.y - right!.y)).toBeLessThan(1);
    expect(left!.x).toBeGreaterThanOrEqual(0);
    expect(right!.x).toBeGreaterThan(left!.x);
    expect(right!.x + right!.width).toBeLessThanOrEqual(390);
    expect(await table.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
    expect(await horizontalOverflow(page)).toBe(0);
  });
}

for (const width of [390, 1440]) {
  test(`a tie has no icon and a win is named at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/compare/watchtower");
    const table = page.getByRole("table");

    const tie = table
      .getByRole("row")
      .filter({ has: page.getByRole("rowheader", { name: "Language" }) });
    await expect(tie.getByRole("cell")).toHaveText(["Go", "TypeScript"]);
    await expect(tie.locator("svg")).toHaveCount(0);

    const win = table
      .getByRole("row")
      .filter({ has: page.getByRole("rowheader", { name: "Web UI" }) });
    await expect(win.getByRole("cell")).toHaveText([
      "Behind: None (CLI only)",
      "Better: Full dashboard",
    ]);
  });
}
