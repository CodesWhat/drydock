import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { SITE_CONFIG, stableCapabilities } from "../src/lib/site-config.ts";
import { buildHomeJsonLd } from "../src/lib/structured-data.ts";
import { versions } from "./docs-versions.mjs";

test("a newer candidate does not change stable provider totals or grant stable roles", () => {
  const split = stableCapabilities({ stableVersion: "1.8.2", version: "1.9.0-rc.15" });
  assert.deepEqual(
    [split.registries, split.triggers, split.notifications, split.actions],
    [23, 21, 17, 4],
  );
  assert.equal(split.roles, false);
  assert.match(split.roleDescription, /single operator on v1\.8/);
  assert.match(split.roleNote, /v1\.9 release candidate/);

  const promoted = stableCapabilities({ stableVersion: "1.9.0", version: "1.10.0-rc.1" });
  assert.deepEqual(
    [promoted.registries, promoted.triggers, promoted.notifications, promoted.actions],
    [27, 34, 28, 6],
  );
  assert.equal(promoted.roles, true);
  assert.match(promoted.roleDescription, /viewer, operator and admin/);
  assert.equal(promoted.roleNote, "");
});

test("a new stable line must supply its own counts", () => {
  assert.throws(
    () => stableCapabilities({ stableVersion: "99.0.0", version: "99.0.0" }),
    /Missing stable provider counts/,
  );
});

test("stable JSON-LD and FAQ agree with the published docs inventory", () => {
  const line = stableCapabilities(SITE_CONFIG);
  const { source } = versions.find(({ slug }) => slug === line.line);
  function count(section) {
    const url = new URL(
      `../../../content/docs/${source}/configuration/${section}/meta.json`,
      import.meta.url,
    );
    return JSON.parse(readFileSync(url, "utf8")).pages.filter((page) => page !== "index").length;
  }
  const registries = count("registries");
  const triggers = count("triggers");
  const nodes = buildHomeJsonLd()["@graph"];
  const software = nodes.find((node) => node["@type"] === "SoftwareApplication");
  assert.equal(software.softwareVersion, SITE_CONFIG.stableVersion);
  assert.ok(software.featureList.includes(`${registries} Registries`));
  assert.ok(software.featureList.includes(`${triggers} Triggers`));
  assert.ok(software.description.includes(`${registries} registries`));
  assert.ok(software.description.includes(`${triggers} triggers`));
  const faq = nodes.find((node) => node["@type"] === "FAQPage");
  const answer = faq.mainEntity.find((item) => item.name.includes("registries")).acceptedAnswer
    .text;
  assert.ok(answer.includes(`${registries} registry providers`));
  if (line.line === "v1.8") assert.doesNotMatch(answer, /Elastic|Linode|Scaleway|ProGet/);
});
