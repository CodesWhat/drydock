import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as marketing from "../src/lib/site-content.ts";

const proofSource = readFileSync(
  new URL("../src/components/github-badges.tsx", import.meta.url),
  "utf8",
);
const siteContent = readFileSync(new URL("../src/lib/site-content.ts", import.meta.url), "utf8");
const faqSource = readFileSync(new URL("../src/app/data/faq.ts", import.meta.url), "utf8");

test("hero scopes its 100% coverage claim to TypeScript", () => {
  assert.match(proofSource, /<b>100%<\/b> (?:TS|TypeScript) coverage/);
});

test("the coverage claim stays scoped and the long scope note is not on the homepage", () => {
  assert.doesNotMatch(proofSource, /<li title=/);
  assert.doesNotMatch(proofSource, /website-proof-note|COVERAGE_SCOPE|Coverage scope/);
  assert.match(proofSource, /alt: "100% backend coverage"/);
  assert.doesNotMatch(faqSource, /question: "[^"]*coverage/i);
});

test("hero proof counts match the feature card counts", () => {
  const registries = siteContent.match(/title: "(\d+) Registries"/)?.[1];
  const triggers = siteContent.match(/title: "(\d+) Triggers"/)?.[1];
  assert.ok(registries && triggers);
  assert.match(proofSource, new RegExp(`<b>${registries}</b> registries`));
  assert.match(proofSource, new RegExp(`<b>${triggers}</b> triggers`));
});

test("hero H1 states the monitor-first stance and keeps a space between its lines", () => {
  const hero = readFileSync(new URL("../src/components/hero.tsx", import.meta.url), "utf8");
  assert.match(hero, /Know what changed <span>before anything updates<\/span>/);
  assert.doesNotMatch(hero, /Container Update\s*<span>/);
});

test("hero offers the live demo as a CTA", () => {
  const cta = readFileSync(new URL("../src/components/cta-buttons.tsx", import.meta.url), "utf8");
  assert.match(cta, /placement === "hero"/);
  assert.match(cta, /href="#demo"/);
  assert.match(cta, /Try the live demo/);
});

test("features section leads with the lifecycle and lists Update Bouncer and approvals", () => {
  const features = readFileSync(new URL("../src/components/features.tsx", import.meta.url), "utf8");
  assert.match(features, /See it, check it, then update it/);
  assert.match(features, /no paid tier/);
  const titles = marketing.features.map((feature) => feature.title);
  for (const title of ["Update Bouncer", "Approval Queue", "Image Backup", "Dry-Run Preview"]) {
    assert.ok(titles.includes(title), `${title} needs a feature card`);
  }
  assert.doesNotMatch(siteContent, /Feature-flagged for safety/);
});

test("v1.8 roadmap identifies an opt-in candidate without claiming GA", () => {
  const milestone = siteContent.match(/version: "v1\.8\.0-rc\.16",([\s\S]*?)(?=\n {2}\},)/)?.[1];
  assert.ok(milestone, "v1.8 must have a roadmap entry");
  assert.match(milestone, /title: "[^"]*RC[^"]*testing only/i);
  assert.match(milestone, /Landed:.*drydock\.yml/);
  assert.match(milestone, /Landed:.*revision-checked.*editors/);
  assert.match(milestone, /Landed:.*fleet.*bulk/i);
  assert.match(milestone, /Landed:.*SQLite/);
  assert.doesNotMatch(milestone, /status: "released"|Config file and API foundation/);
});

test("v1.9 roadmap identifies an opt-in candidate without claiming GA", () => {
  const milestone = siteContent.match(/version: "v1\.9\.0-rc\.2",([\s\S]*?)(?=\n {2}\},)/)?.[1];
  assert.ok(milestone, "v1.9 must have a roadmap entry");
  assert.match(milestone, /title: "[^"]*RC[^"]*testing only/i);
  assert.match(milestone, /Landed:.*ceilings/);
  assert.match(milestone, /Landed:.*file watcher/);
  assert.doesNotMatch(milestone, /status: "released"/);
});

test("roadmap HEAD follows the active RC while retaining older candidates", () => {
  assert.equal(typeof marketing.getRoadmapHead, "function");
  assert.equal(marketing.getRoadmapHead().version, "v1.9.0-rc.2");
  assert.equal(marketing.roadmap.find((item) => item.version === "v1.7.0").status, "released");
  assert.equal(
    marketing.getRoadmapHead(marketing.roadmap.filter((item) => item.status === "released"))
      .version,
    "v1.7.1",
  );
  assert.equal(marketing.getRoadmapHead([]), undefined);
});

test("star history chart renders both themes, no client JS, linked to star-history.com", () => {
  const chart = readFileSync(
    new URL("../src/components/star-history.tsx", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(chart, /^"use client"/m);
  assert.doesNotMatch(chart, /fetch\(|<picture/);
  assert.match(
    chart,
    /api\.star-history\.com\/svg\?repos=\$\{encodeURIComponent\(REPO_SLUG\.toLowerCase\(\)\)\}/,
  );
  assert.match(chart, /&theme=dark/);
  assert.match(chart, /www\.star-history\.com\/#/);
  assert.equal((chart.match(/width=\{800\}/g) ?? []).length, 2);
  assert.equal((chart.match(/loading="lazy"/g) ?? []).length, 2);
  const page = readFileSync(new URL("../src/app/page.tsx", import.meta.url), "utf8");
  assert.match(page, /<StarHistory \/>/);
});
