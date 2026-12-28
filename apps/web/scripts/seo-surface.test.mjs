import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { buildLlmsTxt } from "../src/lib/llms-txt.ts";
import { resolveLastModified } from "../src/lib/seo-lastmod.ts";
import * as siteConfig from "../src/lib/site-config.ts";
import { versions } from "./docs-versions.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("DOCS_ROOT is derived from the first docs version", () => {
  assert.equal(siteConfig.DOCS_ROOT, `/docs/${versions[0].slug}`);
});

test("sitemap lists only current docs and omits request-time lastmod", () => {
  const source = read("../src/app/sitemap.ts");
  assert.match(source, /DOCS_ROOT/);
  assert.match(source, /\.filter\(/);
  assert.doesNotMatch(source, /new Date\(\)/);
  assert.doesNotMatch(source, /changeFrequency|priority/);
});

test("sitemap dates docs pages from the build manifest, not the request", () => {
  const source = read("../src/app/sitemap.ts");
  assert.match(source, /seo-generated\.json/);
  assert.match(source, /resolveLastModified\(page\.url, generated\.docsLastmod\)/);
  assert.doesNotMatch(source, /builtAt/);
});

test("resolveLastModified returns the git date, and nothing for an undated URL", () => {
  const manifest = { "/docs/v9/quickstart": "2026-02-02T00:00:00.000Z" };
  assert.equal(
    resolveLastModified("/docs/v9/quickstart", manifest)?.toISOString(),
    "2026-02-02T00:00:00.000Z",
  );
  // A shallow clone or no git gives an empty manifest. Stamping the build time
  // would move every URL on each deploy, so the lastmod is left out instead.
  assert.equal(resolveLastModified("/docs/v9/other", manifest), undefined);
  assert.equal(resolveLastModified("/docs/v9/quickstart", {}), undefined);
});

test("a docs page with no date has no lastModified key in the sitemap entry", () => {
  const source = read("../src/app/sitemap.ts");
  assert.match(source, /\.\.\.\(lastModified \? \{ lastModified \} : \{\}\)/);
});

test("the SEO artifacts are generated before dev, build and fumadocs, and stay out of git", () => {
  const pkg = JSON.parse(read("../package.json"));
  assert.equal(pkg.scripts["generate:seo"], "node scripts/seo-artifacts.mjs");
  for (const name of ["dev", "build", "postinstall"]) {
    assert.match(
      pkg.scripts[name],
      /sync:docs && npm run generate:seo/,
      `${name} generates SEO files`,
    );
  }
  const ignore = read("../.gitignore");
  assert.match(ignore, /^\/public\/llms-full\.txt$/m);
  assert.match(ignore, /^\/src\/lib\/seo-generated\.json$/m);
});

test("llms.txt points at llms-full.txt", () => {
  assert.match(read("../src/app/llms.txt/route.ts"), /\/llms-full\.txt/);
});

test("nav, footer and CTA docs links go straight to DOCS_ROOT", () => {
  for (const file of ["header-nav", "footer", "mobile-navigation", "cta-buttons", "get-started"]) {
    const source = read(`../src/components/${file}.tsx`);
    assert.doesNotMatch(source, /["'`]\/docs["'`/]/, `${file} must not link to bare /docs`);
    assert.match(source, /DOCS_ROOT/, `${file} must use DOCS_ROOT`);
  }
  assert.doesNotMatch(read("../src/app/not-found.tsx"), /href="\/docs"/);
});

test("the /docs/current redirect stays temporary", async () => {
  const { default: nextConfig } = await import("../next.config.mjs");
  const redirects = await nextConfig.redirects();
  const current = redirects.find((r) => r.source === "/docs/current/:path*");
  assert.equal(current?.permanent, false);
});

test("docs metadata carries social images and a branded og title", () => {
  const source = read("../src/app/docs/[[...slug]]/page.tsx");
  const openGraph = source.match(/openGraph: \{[\s\S]*?\n {4}\},/)?.[0] ?? "";
  const twitter = source.match(/twitter: \{[\s\S]*?\n {4}\},/)?.[0] ?? "";
  assert.match(openGraph, /images:/);
  assert.match(twitter, /images:/);
  assert.match(source, /Drydock Documentation \| Docker Container Update Monitor/);
});

test("the 404 page leaves robots to Next so only one tag renders", () => {
  assert.doesNotMatch(read("../src/app/not-found.tsx"), /^\s*robots:/m);
});

test("site title and description carry the search phrase and the stable counts", () => {
  assert.match(siteConfig.SITE_CONFIG.title, /Docker/);
  assert.match(siteConfig.SITE_CONFIG.title, /Self-Hosted/);
  assert.match(siteConfig.SITE_CONFIG.description, /Docker/);
  assert.ok(
    siteConfig.SITE_CONFIG.description.includes(
      `${siteConfig.STABLE_CAPABILITIES.registries} registries`,
    ),
  );
  assert.ok(
    siteConfig.SITE_CONFIG.description.includes(
      `${siteConfig.STABLE_CAPABILITIES.triggers} triggers`,
    ),
  );
  assert.ok(siteConfig.SITE_CONFIG.description.length <= 160);
  const structured = read("../src/lib/structured-data.ts");
  assert.match(structured, /description: SITE_CONFIG\.description/);
  assert.doesNotMatch(structured, /built in TypeScript/);
  assert.doesNotMatch(read("../src/app/page.tsx"), /built in TypeScript/);
});

test("llms.txt is built in llmstxt.org shape from resolved links", () => {
  const text = buildLlmsTxt({
    name: "Drydock",
    description: "A description.",
    docs: [{ title: "Docs", url: "https://example.test/docs/v1.8" }],
    comparisons: [],
    project: [{ title: "GitHub", url: "https://github.com/x/y", note: "source" }],
  });
  assert.equal(
    text,
    [
      "# Drydock",
      "",
      "> A description.",
      "",
      "## Docs",
      "",
      "- [Docs](https://example.test/docs/v1.8)",
      "",
      "## Project",
      "",
      "- [GitHub](https://github.com/x/y): source",
      "",
    ].join("\n"),
  );
});

test("llms.txt route is static text/plain and reads the current docs tree", () => {
  const source = read("../src/app/llms.txt/route.ts");
  assert.match(source, /text\/plain/);
  assert.match(source, /force-static/);
  assert.match(source, /DOCS_VERSION/);
});

test("hero links stable first and keeps the migration warning on the RC quick start", () => {
  const hero = read("../src/components/hero.tsx");
  assert.match(hero, /SITE_CONFIG\.stableVersion/);
  assert.match(hero, /stable/);
  assert.match(hero, /STABLE_DOCS_ROOT\}\/quickstart[\s\S]+DOCS_ROOT\}\/quickstart/);
  assert.match(hero, /version\.includes\("-rc\."\)[\s\S]+Test v\{SITE_CONFIG\.version\}/);
  assert.match(read("../../../content/docs/current/quickstart/index.mdx"), /upgrade-from-json/);
  assert.equal(siteConfig.SITE_CONFIG.version, siteConfig.SITE_CONFIG.stableVersion);
});

test("homepage comparison is Drydock, WUD, Arcane and Portainer with sourced cells", () => {
  const source = read("../src/components/compare-section.tsx");
  assert.match(source, /const tools = \[SITE_CONFIG\.name, "WUD", "Arcane", "Portainer"\]/);
  assert.doesNotMatch(source, /Diun|diun/);
  assert.doesNotMatch(source, /watchtower: "|Archived/);
  assert.match(
    source,
    /label: "Distributed agents",\s*drydock: "yes",\s*wud: "partial",\s*arcane: "yes",\s*portainer: "yes"/,
  );
  assert.match(
    source,
    /label: "Vulnerability scanning",\s*drydock: "yes",\s*wud: "no",\s*arcane: "yes",\s*portainer: "partial"/,
  );
  assert.match(
    source,
    /label: "RBAC \/ multi-user roles",\s*drydock: STABLE_CAPABILITIES\.roles \? "yes" : "no",\s*wud: "yes",\s*arcane: "yes",\s*portainer: "partial"/,
  );
  for (const label of [
    "Pending-approval queue",
    "Maintenance windows",
    "Audit log",
    "Swarm / Kubernetes / Nomad",
    "One-shot CI mode",
  ]) {
    assert.ok(source.includes(`label: "${label}"`), `${label} row`);
  }
});

test("homepage comparison leaves migration and not-yet-supported detail to the comparison pages", () => {
  const source = read("../src/components/compare-section.tsx");
  assert.doesNotMatch(source, /Probably not for you yet|config migrate --dry-run/);
  assert.match(read("../src/lib/comparison-route-data/wud.tsx"), /config migrate --dry-run/);
});

test("comparison page metadata stays inside SERP length and uses the alternative pattern for dead tools", () => {
  const dir = "../src/lib/comparison-route-data/";
  const alternatives = ["watchtower", "wud", "dockge", "ouroboros"];
  for (const slug of [
    ...alternatives,
    "arcane",
    "diun",
    "dockhand",
    "dozzle",
    "komodo",
    "portainer",
  ]) {
    const source = read(`${dir}${slug}.tsx`);
    const title = source.match(/metadataTitle:\s*"([^"]+)"/)?.[1];
    const description = source
      .match(/metadataDescription:\s*["`]([^"`]+)["`]/)?.[1]
      ?.replace(
        "${STABLE_CAPABILITIES.registries}",
        String(siteConfig.STABLE_CAPABILITIES.registries),
      );
    assert.ok(title && title.length <= 60, `${slug} title is ${title?.length} chars`);
    assert.ok(
      description && description.length <= 155,
      `${slug} description is ${description?.length} chars`,
    );
    assert.match(
      title,
      alternatives.includes(slug)
        ? /Alternative: Drydock vs /
        : /vs Drydock: Container Update Comparison$/,
    );
  }
});

test("roadmap does not claim static-image monitoring shipped and matches the README rows", async () => {
  const { roadmap } = await import("../src/lib/site-content.ts");
  const v17 = roadmap.find((m) => m.version === "v1.7.0");
  assert.doesNotMatch(v17.items.join(" "), /static-image|Image cleanup/i);
  assert.doesNotMatch(v17.title, /latest stable/i);
  assert.ok(roadmap.some((m) => m.version === "v1.9.0" && m.status === "released"));
  assert.ok(roadmap.some((m) => m.version === "v2.0+"));
  for (const gone of ["v2.1.0", "v2.2.0", "v2.3.0", "v2.4.0", "v3.0.0", "v3.1.0"]) {
    assert.ok(!roadmap.some((m) => m.version === gone), `${gone} is collapsed into v2.0+`);
  }
});

test("v1.10 community work stays separate from the active candidate", async () => {
  const { getRoadmapHead, roadmap } = await import("../src/lib/site-content.ts");
  const development = roadmap.find((row) => row.version === "v1.10");
  assert.equal(development.status, "planned");
  assert.notEqual(getRoadmapHead(), development);
  const items = development.items.join(" ");
  assert.match(items, /cross-host dependency/i);
  assert.match(items, /stage shared Compose image tags/i);
  assert.match(items, /Containers search with autocomplete and removable filter chips/i);
});

test("get-started says what the quick start turns off", () => {
  const source = read("../src/components/get-started.tsx");
  assert.match(source, /DD_ANONYMOUS_AUTH_CONFIRM=true/);
  assert.doesNotMatch(source, /Get started in seconds/);
});

test("watchtower page title and lead say alternative and name the fork", () => {
  const source = read("../src/lib/comparison-route-data/watchtower.tsx");
  assert.match(source, /metadataTitle: "Watchtower Alternative/);
  assert.match(source, /heroTitle: "Watchtower alternative/);
  assert.match(source, /nicholas-fedor\/watchtower/);
  assert.match(source, /v1\.7\.1/);
});

test("watchtower comparison page links to the migration guide and the guide exists", () => {
  const source = read("../src/lib/comparison-route-data/watchtower.tsx");
  assert.match(source, /\/docs\/guides\/migrating-from-watchtower/);
  assert.ok(
    existsSync(
      new URL(
        "../../../content/docs/current/guides/migrating-from-watchtower/index.mdx",
        import.meta.url,
      ),
    ),
  );
});

test("WUD appears only as a competitor: no fork or derived-from wording in the site's own copy", () => {
  const wud = read("../src/lib/comparison-route-data/wud.tsx");
  assert.doesNotMatch(wud, /\bfork(ed)?\b|Fork & Evolve|evolved/i);
  const faq = read("../src/app/data/faq.ts");
  assert.doesNotMatch(faq, /\bWUD\b[^.]*\bfork/i);
});

test("competitor pages don't contradict the README matrix", () => {
  const wud = read("../src/lib/comparison-route-data/wud.tsx");
  assert.match(wud, /const wudRegistryCount = 25;/);
  assert.match(wud, /const wudTriggerCount = 33;/);
  for (const [key, competitor] of [
    ["registries", "wudRegistryCount"],
    ["triggers", "wudTriggerCount"],
  ]) {
    assert.ok(wud.includes(`countWinner(STABLE_CAPABILITIES.${key}, ${competitor})`));
  }
  assert.match(wud, /Lifecycle hooks\|Yes[^|]*\|[^|]*\|tie/);
  assert.match(
    wud,
    /RBAC \/ multi-user roles\|Yes[^|]*\|\$\{ROLE_DESCRIPTION\}\|\$\{STABLE_CAPABILITIES.roles \? "tie" : "competitor"\}/,
  );
  for (const page of ["wud", "arcane", "portainer", "dozzle"]) {
    assert.doesNotMatch(
      read(`../src/lib/comparison-route-data/${page}.tsx`),
      /single-tier authenticated access|RBAC\|[^|]*\|Planned\||has no RBAC/,
    );
  }
  assert.doesNotMatch(wud, /11 more registries|None of these exist in WUD|Lifecycle hooks\|None/);
  const dozzle = read("../src/lib/comparison-route-data/dozzle.tsx");
  assert.doesNotMatch(
    dozzle,
    /Image update detection\|No\||Auto-update containers\|No\||doesn't manage container updates|doesn't monitor for image updates/,
  );
  assert.doesNotMatch(read("../src/lib/comparison-route-data/diun.tsx"), /REST API\|None/);
});

test("the stable docs line is derived from SITE_CONFIG.stableVersion", () => {
  const [major, minor] = siteConfig.SITE_CONFIG.stableVersion.split(".");
  assert.equal(siteConfig.STABLE_DOCS_VERSION, `v${major}.${minor}`);
  assert.equal(siteConfig.STABLE_DOCS_ROOT, `/docs/${siteConfig.STABLE_DOCS_VERSION}`);
  assert.ok(versions.some((v) => v.slug === siteConfig.STABLE_DOCS_VERSION));
});

test("only lines newer than the stable line count as pre-release", () => {
  const stableIndex = versions.findIndex((v) => v.slug === siteConfig.STABLE_DOCS_VERSION);
  for (const [index, v] of versions.entries()) {
    assert.equal(siteConfig.isPreReleaseDocsLine(v.slug), index < stableIndex, v.slug);
  }
  assert.equal(siteConfig.isPreReleaseDocsLine("v9.9"), false);
});

test("docs pages self-canonicalise and show the pre-release notice", () => {
  const source = read("../src/app/docs/[[...slug]]/page.tsx");
  assert.match(source, /const canonical = url;/);
  assert.doesNotMatch(source, /isArchived|currentCounterpart/);
  assert.match(source, /isPreReleaseDocsLine\(versionSlug\)/);
  assert.match(source, /getDocsPage\(\[STABLE_DOCS_VERSION, \.\.\.rest\]\)/);
  assert.match(source, /stableCounterpart\?\.url \?\? STABLE_DOCS_ROOT/);
});

test("docs og images carry dimensions, alt text and locale", () => {
  const source = read("../src/app/docs/[[...slug]]/page.tsx");
  const openGraph = source.match(/openGraph: \{[\s\S]*?\n {4}\},/)?.[0] ?? "";
  assert.match(openGraph, /width: 1200, height: 630, alt:/);
  assert.match(openGraph, /locale: SITE_CONFIG\.locale/);
});

test("the 404 page has its own twitter card, not the homepage's", () => {
  const source = read("../src/app/not-found.tsx");
  const twitter = source.match(/twitter: \{[\s\S]*?\n {2}\},/)?.[0] ?? "";
  assert.match(twitter, /title: `Page Not Found/);
  assert.match(twitter, /images:/);
  assert.match(source, /locale: SITE_CONFIG\.locale/);
});
