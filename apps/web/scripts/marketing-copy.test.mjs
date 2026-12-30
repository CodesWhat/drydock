import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { STABLE_CAPABILITIES } from "../src/lib/site-config.ts";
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
  const titles = marketing.features.map((feature) => feature.title);
  assert.ok(titles.includes(`${STABLE_CAPABILITIES.registries} Registries`));
  assert.ok(titles.includes(`${STABLE_CAPABILITIES.triggers} Triggers`));
  assert.ok(proofSource.includes("<b>{STABLE_CAPABILITIES.registries}</b> registries"));
  assert.ok(proofSource.includes("<b>{STABLE_CAPABILITIES.triggers}</b> triggers"));
});

test("hero H1 states the monitor-first stance and keeps a space between its lines", () => {
  const hero = readFileSync(new URL("../src/components/hero.tsx", import.meta.url), "utf8");
  assert.match(hero, /Review Docker updates <span>before they run\.<\/span>/);
  assert.doesNotMatch(hero, /GitHubBadges/);
  assert.match(hero, /STABLE_DOCS_ROOT.*quickstart/);
  assert.match(hero, /Test v\{SITE_CONFIG.version\}/);
  assert.match(siteContent, /Available since v1\.8\.0/);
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

test("v1.8.1 roadmap entry is the GA security maintenance release", () => {
  const milestone = siteContent.match(/version: "v1\.8\.1",([\s\S]*?)(?=\n {2}\},)/)?.[1];
  assert.ok(milestone, "v1.8.1 must have a roadmap entry");
  assert.match(milestone, /title: "[^"]*GA 2026-12-14/);
  assert.match(milestone, /status: "released"/);
  assert.match(milestone, /GHSA-37g9-w4hg-h9qr/);
  assert.doesNotMatch(siteContent, /version: "v1\.8\.1-rc\.1"/);
});

test("v1.9 roadmap identifies the promoted release", () => {
  const milestone = siteContent.match(/version: "v1\.9\.0",([\s\S]*?)(?=\n {2}\},)/)?.[1];
  assert.ok(milestone, "v1.9 must have a roadmap entry");
  assert.match(milestone, /title: "[^"]*GA 2026-12-27/i);
  assert.doesNotMatch(milestone, /Landed/);
  assert.match(milestone, /ceilings/);
  assert.match(milestone, /file watcher/);
  assert.match(milestone, /admin user management and role-aware controls/i);
  assert.match(milestone, /WUD and Watchtower migration/);
  assert.match(milestone, /status: "released"/);
});

test("v1.10 roadmap identifies an opt-in candidate without claiming GA", () => {
  const milestone = siteContent.match(/version: "v1\.10\.0-rc\.2",([\s\S]*?)(?=\n {2}\},)/)?.[1];
  assert.ok(milestone, "v1.10 must have a roadmap entry");
  assert.match(milestone, /title: "[^"]*RC[^"]*testing only/i);
  assert.match(milestone, /Landed:.*image builds/);
  assert.match(milestone, /Landed:.*network graph/);
  assert.doesNotMatch(milestone, /status: "released"/);
});

test("roadmap HEAD follows the active RC while retaining older releases", () => {
  assert.equal(typeof marketing.getRoadmapHead, "function");
  assert.equal(marketing.getRoadmapHead().version, "v1.10.0-rc.2");
  assert.equal(marketing.roadmap.find((item) => item.version === "v1.7.0").status, "released");
  assert.equal(
    marketing.getRoadmapHead(marketing.roadmap.filter((item) => item.status === "released"))
      .version,
    "v1.9.0",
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

test("roadmap copy tracks the current 1.8 candidate and drops retired v2.0+ items", () => {
  assert.doesNotMatch(siteContent, /rc\.17/);
  const v2 = siteContent.match(/version: "v2\.0\+",([\s\S]*?)(?=\n {2}\},)/)?.[1];
  assert.ok(v2, "v2.0+ must have a roadmap entry");
  assert.doesNotMatch(v2, /GitOps|canary/i);
  assert.match(v2, /Swarm and Kubernetes watchers/);
  assert.match(v2, /LDAP\/AD/);
});

test("WUD comparison no longer treats one-shot CI as a WUD-only advantage", () => {
  const wud = readFileSync(
    new URL("../src/lib/comparison-route-data/wud.tsx", import.meta.url),
    "utf8",
  );
  const row = wud.split("\n").find((line) => line.startsWith("One-shot CI mode|"));
  assert.ok(row, "wud.tsx needs a one-shot row");
  assert.doesNotMatch(row, /\|competitor$/);
  assert.match(row, /scan/);
  assert.doesNotMatch(wud, /WUD has a one-shot CI mode/);
  assert.match(wud, /Grype/);
  for (const label of ["Approval queue", "Security gate", "Release-count maturity"]) {
    assert.match(wud, new RegExp(`^${label}\\|`, "m"));
  }
  assert.match(wud, /^Dependency-aware update ordering\|Yes[^|]*\|Yes[^|]*\|tie$/m);
});

test("Arcane comparison lists all seven API key scopes", () => {
  const arcane = readFileSync(
    new URL("../src/lib/comparison-route-data/arcane.tsx", import.meta.url),
    "utf8",
  );
  for (const scope of [
    "read",
    "containers:watch",
    "containers:control",
    "containers:update",
    "triggers:test",
    "api-keys:manage",
    "admin",
  ]) {
    assert.ok(arcane.includes(scope), `arcane.tsx must name the ${scope} scope`);
  }
});

test("roadmap lists v1.8.2 and matches the README rows for v1.10 and v2.0+", () => {
  const titled = Object.fromEntries(marketing.roadmap.map((item) => [item.version, item]));
  assert.match(titled["v1.8.2"].title, /GA 2026-12-27/);
  const next = titled["v1.10.0-rc.2"].items.join("\n");
  for (const phrase of [
    /image builds/i,
    /volume browser/i,
    /network graph/i,
    /cross-host dependency/i,
    /Compose image tags in an env file/i,
    /search/i,
  ]) {
    assert.match(next, phrase);
  }
  assert.deepEqual(titled["v2.0+"].items, [
    "Swarm and Kubernetes watchers",
    "Web terminal",
    "LDAP/AD",
  ]);
  for (const item of marketing.roadmap) {
    assert.doesNotMatch(item.title, /\p{Extended_Pictographic}/u, item.version);
    assert.equal("emoji" in item, false, item.version);
  }
});
