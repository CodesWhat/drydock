// Checks against the production build in .next. Skipped when no build exists or it is
// older than the newest file under src or content/docs
// (`npm run build` first); the build itself is what proves the static render.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import nextConfig from "../next.config.mjs";
import { staleBuildReason } from "./built-site-staleness.mjs";
import { escapeRegExp, versions } from "./docs-versions.mjs";

const next = new URL("../.next/", import.meta.url);
const staleReason = staleBuildReason(fileURLToPath(new URL("BUILD_ID", next)), [
  fileURLToPath(new URL("../src", import.meta.url)),
  fileURLToPath(new URL("../../../content/docs", import.meta.url)),
]);
const built = !staleReason && existsSync(new URL("prerender-manifest.json", next));
const opts = { skip: built ? false : staleReason || "no .next build (run `npm run build`)" };

const read = (path) => readFileSync(new URL(path, next), "utf8");
const manifest = built ? JSON.parse(read("prerender-manifest.json")) : { routes: {} };
const prerendered = new Set(Object.keys(manifest.routes));
const publicFile = (path) => existsSync(new URL(`../public${path}`, import.meta.url));

const redirectRules = built ? await nextConfig.redirects() : [];
const redirectsAway = (path) =>
  redirectRules.some((rule) => {
    const source = rule.source.replace(/:path\*/u, "(.*)").replace(/:path\((.*)\)$/u, "($1)");
    return new RegExp(`^${source}$`, "u").test(path);
  });

const resolves = (path) =>
  prerendered.has(path) || publicFile(path) || path.startsWith("/_next/") || redirectsAway(path);

function internalHrefs(html) {
  const hrefs = new Set();
  for (const [, href] of html.matchAll(/<a\b[^>]*?\shref="([^"]+)"/gu)) {
    if (!href.startsWith("/") || href.startsWith("//")) continue;
    hrefs.add(href.split("#")[0].split("?")[0].replace(/\/$/u, "") || "/");
  }
  hrefs.delete("");
  return hrefs;
}

test("every sitemap URL maps to a prerendered route (no 404s)", opts, () => {
  const urls = [...read("server/app/sitemap.xml.body").matchAll(/<loc>([^<]+)<\/loc>/gu)].map(
    (match) => new URL(match[1]),
  );
  assert.ok(urls.length > 20);
  const missing = urls
    .map((url) => url.pathname.replace(/\/$/u, "") || "/")
    .filter((path) => !prerendered.has(path));
  assert.deepEqual(missing, []);
});

test("sitemap lists only current docs, never an archived version", opts, () => {
  const body = read("server/app/sitemap.xml.body");
  assert.match(body, /\/docs\/v1\.10/u);
  assert.doesNotMatch(body, /\/docs\/v1\.[0-9]\b/u);
});

test("marketing pages and every docs version are prerendered, none is dynamic", opts, () => {
  for (const path of [
    "/",
    "/compare",
    "/security",
    "/docs/v1.10",
    "/docs/v1.9",
    "/docs/v1.7",
    "/docs/v1.3",
  ]) {
    assert.ok(prerendered.has(path), `${path} is not prerendered`);
  }
  assert.ok(!existsSync(new URL("server/middleware.js", next)), "a middleware/proxy bundle exists");
  assert.ok(!existsSync(new URL("server/proxy.js", next)), "a middleware/proxy bundle exists");
});

test("every internal link on / and the docs landing resolves", opts, () => {
  const unresolved = [];
  let checked = 0;
  for (const [page, file] of [
    ["/", "server/app/index.html"],
    ["/docs/v1.10", "server/app/docs/v1.10.html"],
  ]) {
    for (const href of internalHrefs(read(file))) {
      checked += 1;
      if (!resolves(href)) unresolved.push(`${page} -> ${href}`);
    }
  }
  assert.ok(checked > 20, `only ${checked} links found`);
  assert.deepEqual(unresolved, []);
});

test(
  "docs roots and quickstarts keep their own canonical URLs and archive only historical lines",
  opts,
  async () => {
    const { BASE_URL, DOCS_VERSION, STABLE_DOCS_VERSION } = await import(
      "../src/lib/site-config.ts"
    );
    for (const [version, historical] of [
      [DOCS_VERSION, false],
      [STABLE_DOCS_VERSION, false],
      ["v1.7", true],
    ]) {
      for (const path of [`/docs/${version}`, `/docs/${version}/quickstart`]) {
        const url = `${BASE_URL}${path}`;
        const html = read(`server/app${path}.html`);
        const canonical = html.match(/<link rel="canonical" href="([^"]+)"/u)?.[1];
        assert.equal(canonical, url, path);

        const graph = html.match(
          /<script\b[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/u,
        )?.[1];
        assert.ok(graph, `${path} is missing JSON-LD`);
        const article = JSON.parse(graph)["@graph"].find((node) => node["@type"] === "TechArticle");
        assert.ok(article, `${path} is missing a TechArticle`);
        assert.equal(article.url, url, path);
        assert.equal(article.creativeWorkStatus, historical ? "Archived" : undefined, path);
        assert.equal(
          article.isPartOf?.name,
          historical ? `Drydock ${version} documentation (archived)` : undefined,
          path,
        );
      }
    }
  },
);

test("pre-release docs lines show a notice linking to the stable line", opts, async () => {
  const { isPreReleaseDocsLine, STABLE_DOCS_VERSION } = await import("../src/lib/site-config.ts");
  const notice = /Pre-release docs/u;
  const stableLink = new RegExp(
    `href="/docs/${escapeRegExp(STABLE_DOCS_VERSION)}[^"]*"[^>]*>(?:matching page|docs)`,
    "u",
  );
  // Right after a GA there is no pre-release line, and no page may show the notice.
  for (const { slug } of versions) {
    const html = read(`server/app/docs/${slug}.html`);
    if (isPreReleaseDocsLine(slug)) {
      assert.match(html, notice, `/docs/${slug} has no pre-release notice`);
      assert.match(html, stableLink, `/docs/${slug} notice does not link to the stable line`);
    } else {
      assert.doesNotMatch(html, notice, `/docs/${slug} shows a pre-release notice`);
    }
  }
});

test("robots.txt does not disallow archived docs versions", opts, () => {
  const body = read("server/app/robots.txt.body");
  assert.doesNotMatch(body, /Disallow: \/docs\//u);
});

test(
  "homepage and comparisons show stable provider counts and role availability",
  opts,
  async () => {
    const { STABLE_CAPABILITIES: stable } = await import("../src/lib/site-config.ts");
    const text = (file) =>
      read(`server/app/${file}.html`)
        .replace(/<script\b[^>]*>[\s\S]*?<\/script\b[^>]*>/giu, " ")
        .replace(/<[^>]+>/gu, " ")
        .replace(/\s+/gu, " ");
    const home = text("index");
    assert.ok(home.includes(`RBAC / multi-user roles ${stable.roles ? "Yes" : "No"} `));
    if (stable.roleNote) assert.ok(home.includes(stable.roleNote));
    const comparisons = [...prerendered].filter((path) => path.startsWith("/compare/"));
    assert.ok(comparisons.includes("/compare/wud"));
    for (const path of comparisons) {
      const copy = text(path.slice(1));
      assert.match(
        copy,
        new RegExp(`\\b${stable.registries} (?:registr|dedicated|named)`, "i"),
        path,
      );
      assert.match(copy, new RegExp(`\\b${stable.triggers} (?:native )?trigger`, "i"), path);
      if (
        ["/compare/wud", "/compare/arcane", "/compare/dozzle", "/compare/portainer"].includes(path)
      ) {
        assert.ok(copy.includes(stable.roleDescription), path);
      }
    }
  },
);

test("FAQ answers wrap long configuration names on narrow screens", opts, () => {
  const answers = [
    ...read("server/app/index.html").matchAll(/<p\b[^>]*id="faq-answer-\d+"[^>]*>/gu),
  ];
  assert.ok(answers.length > 0);
  for (const [answer] of answers) assert.match(answer, /\bwrap-anywhere\b/u);
});
