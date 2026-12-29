import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { COMPARISON_CELLS } from "../src/lib/comparison-cells.ts";

const data = new URL("../src/lib/comparison-route-data/", import.meta.url);
const slugs = readdirSync(data)
  .filter((file) => file.endsWith(".tsx"))
  .map((file) => file.slice(0, -4));
const read = (slug) => readFileSync(new URL(`${slug}.tsx`, data), "utf8");

// The row each tool page uses for a matrix column.
const ROWS = {
  autoupdate: /^Auto-update( containers)?$/,
  rollback: /^(Rollback|Image backup & rollback)$/,
  vulnscan: /^(Security|Vulnerability) scanning/,
  agents:
    /^(Distributed agents|Multi-host agents|Multi-host architecture|Distributed\/remote hosts)$/,
};

// A competitor cell starts with the word the matrix icon stands for.
const state = (text) => {
  if (/^Yes\b/.test(text)) return "yes";
  if (/^(No|None)\b/.test(text)) return "no";
  if (/^(Partial|Limited)\b/.test(text)) return "partial";
};

test("every tool page has a matrix row", () => {
  assert.deepEqual(Object.keys(COMPARISON_CELLS).sort(), ["drydock", ...slugs].sort());
});

test("tool pages agree with the matrix on auto-update, rollback, scanning and agents", () => {
  for (const slug of slugs) {
    const rows = read(slug)
      .split("\n")
      .map((line) => line.split("|"))
      .filter((cells) => cells.length === 4);
    for (const [key, feature] of Object.entries(ROWS)) {
      const found = rows.filter(([name]) => feature.test(name));
      assert.equal(found.length, 1, `${slug} needs one ${key} row`);
      const [, competitor, , verdict] = found[0];
      const cell = COMPARISON_CELLS[slug][key];
      assert.equal(state(competitor), cell, `${slug} ${key}: ${competitor}`);
      // Drydock has all four, so it only wins the row where the competitor falls short.
      if (cell === "yes") assert.notEqual(verdict, "self", `${slug} ${key} verdict`);
      else assert.equal(verdict, "self", `${slug} ${key} verdict`);
    }
  }
});

test("each comparison page says which release it was checked against", () => {
  for (const slug of slugs) {
    assert.match(
      read(slug),
      /checked: \{\s*label: "[^"]+ v?\d+\.\d+\.\d+( LTS)?",\s*href: "https:\/\/github\.com\//,
      slug,
    );
  }
});

test("the comparison pages and tables have no em dashes", () => {
  for (const path of [
    ...slugs.map((slug) => `lib/comparison-route-data/${slug}.tsx`),
    "components/compare-matrix.tsx",
    "components/compare-section.tsx",
    "components/comparison-page.tsx",
  ]) {
    const source = readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /\u2014|&mdash;/, path);
  }
});

test("claims the competitor research disproved stay out", () => {
  const all = slugs.map(read).join("\n");
  for (const gone of [
    /no built-in (image or )?vulnerability scanning/i,
    /100.200MB/,
    /digest-only/i,
    /not a general CI API/,
    /no preview option/,
    /no scheduling/,
    /ouroboros archived/,
    /150\+/,
    /relies on Docker credential/,
    /Resource footprint/,
  ]) {
    assert.doesNotMatch(all, gone);
  }
});
