import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const route = (slug) => read(`../src/lib/comparison-route-data/${slug}.tsx`);
const row = (slug, feature) =>
  route(slug)
    .split("\n")
    .find((line) => line.startsWith(`${feature}|`))
    ?.split("|");

test("the comparison run command pastes cleanly and keeps its store", () => {
  const snippet = read("../src/components/docker-run-snippet.tsx");
  const command = snippet.slice(snippet.indexOf("<code"), snippet.indexOf("</code>"));
  assert.doesNotMatch(command, /#\s/);
  assert.match(command, /-v drydock-store:\/store/);
  assert.match(snippet, /Runs without a login\. Add auth before you expose it\./);
});

test("Drydock's own comparison cells match the stable release", () => {
  assert.deepEqual(row("komodo", "Passkey / TOTP 2FA").slice(2), [
    "TOTP; passkeys planned",
    "competitor",
  ]);
  assert.deepEqual(row("komodo", "CLI tool").slice(2), ["Yes (scan, config, totp)", "tie"]);
  assert.match(row("arcane", "Image management (browse, pull, tag, prune)")[2], /prune/i);
  assert.doesNotMatch(route("arcane"), /image prune not yet shipped/);
  assert.match(row("watchtower", "Per-container scheduling")[2], /per watcher/);
  assert.match(row("dozzle", "Log viewer")[2], /regex search and download/);
  assert.match(row("wud", "Container log viewer")[2], /regex search and download/);
  assert.equal(row("wud", "Test framework"), undefined);
  assert.match(route("portainer"), /image bundles no scanner/);
  assert.match(route("dozzle"), /STABLE_CAPABILITIES\.ciTriggers\} CI triggers/);
});

test("unsourced figures and claims stay out", () => {
  assert.doesNotMatch(route("portainer"), /~?80MB/);
  assert.doesNotMatch(route("watchtower"), /under a minute/);
  const page = read("../src/components/comparison-page.tsx");
  assert.doesNotMatch(page, /data sent off your host/);
  assert.match(page, /No SaaS subscription and no account\./);
  assert.doesNotMatch(read("../src/app/data/faq.ts"), /docker compose pull/);
});

test("shared site copy has no em dashes", () => {
  for (const path of [
    "../src/app/compare/page.tsx",
    "../src/app/data/faq.ts",
    "../src/app/security/trivy-supply-chain-march-2026/page.tsx",
    "../src/components/ecosystem.tsx",
    "../src/lib/comparison-route.tsx",
  ]) {
    assert.doesNotMatch(read(path), /\u2014|&mdash;/, path);
  }
  for (const slug of ["arcane", "komodo", "wud", "dockge", "dozzle", "diun"]) {
    assert.doesNotMatch(route(slug).match(/jsonLdName: .*/)[0], /\u2014/, slug);
  }
  assert.match(
    read("../src/app/compare/page.tsx"),
    /Pick a tool to see where it and Drydock differ\./,
  );
});

test("the docs introduction has no emoji and keeps its old anchors", () => {
  const index = read("../../../content/docs/current/index.mdx");
  assert.doesNotMatch(index, /\p{Extended_Pictographic}/u);
  for (const anchor of ["-how-it-works", "-key-features", "-quick-start", "-next-steps"]) {
    assert.match(index, new RegExp(`^## .+ \\{#${anchor}\\}$`, "m"));
  }
});

test("docs keep one skip link and leave the main element to the page", () => {
  const shell = read("../src/components/docs-shell.tsx");
  assert.doesNotMatch(shell, /<main/);
  assert.match(shell, /href="#nd-page"/);
  assert.match(
    read("../src/app/website.css"),
    /#nd-docs-layout > a\[href="#nd-page"\] \{\s*display: none;/,
  );
});
