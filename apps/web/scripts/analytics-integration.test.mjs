import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const webRoot = dirname(fileURLToPath(new URL("../package.json", import.meta.url)));

function source(relativePath) {
  const target = join(webRoot, relativePath);
  return existsSync(target) ? readFileSync(target, "utf8") : "";
}

function walk(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const target = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walk(target));
    else if (entry.isFile()) files.push(target);
  }
  return files;
}

function assertAnalyticsDependencies(packageJson, lockfile) {
  const pin = packageJson.dependencies?.["posthog-js"];
  assert.match(pin, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?![\s\S])/u);
  const [major, minor, patch] = pin.split(".").map(BigInt);
  assert.ok(
    major > 1n || (major === 1n && (minor > 427n || (minor === 427n && patch >= 2n))),
    "PostHog must remain at 1.427.2 or newer",
  );
  assert.equal(lockfile.packages?.[""]?.dependencies?.["posthog-js"], pin);
  assert.equal(lockfile.packages?.["node_modules/posthog-js"]?.version, pin);
  assert.equal(packageJson.dependencies["@vercel/analytics"], undefined);
  assert.equal(packageJson.dependencies["@vercel/speed-insights"], undefined);
}

function dependencyFixture(version = "1.427.2") {
  return {
    manifest: { dependencies: { "posthog-js": version } },
    lockfile: {
      packages: {
        "": { dependencies: { "posthog-js": version } },
        "node_modules/posthog-js": { version },
      },
    },
  };
}

test("PostHog replaces both Vercel telemetry packages at one exact stable version", () => {
  assertAnalyticsDependencies(
    JSON.parse(source("package.json")),
    JSON.parse(source("package-lock.json")),
  );
});

for (const version of ["1.427.2", "1.427.3", "1.428.0", "1.430.2", "2.0.0"]) {
  test(`accepts a consistent stable PostHog pin ${version}`, () => {
    const { manifest, lockfile } = dependencyFixture(version);
    assert.doesNotThrow(() => assertAnalyticsDependencies(manifest, lockfile));
  });
}

for (const version of ["0.0.0", "0.999.999", "1.426.999", "1.427.0", "1.427.1"]) {
  test(`rejects a consistent downgraded PostHog pin ${version}`, () => {
    const { manifest, lockfile } = dependencyFixture(version);
    assert.throws(() => assertAnalyticsDependencies(manifest, lockfile));
  });
}

const invalidVersions = [
  undefined,
  "",
  "^1.427.2",
  "~1.427.2",
  ">=1.427.2",
  "*",
  "latest",
  "v1.427.2",
  "1.427",
  "1.427.2.0",
  "01.427.2",
  "1.427.2-beta.1",
  "1.427.2+build",
  "1.427.2\n",
  "garbage",
];
for (const location of ["manifest", "lock root", "lock install"]) {
  for (const version of invalidVersions) {
    test(`rejects invalid PostHog ${location} version ${JSON.stringify(version)}`, () => {
      const { manifest, lockfile } = dependencyFixture();
      if (location === "manifest") manifest.dependencies["posthog-js"] = version;
      if (location === "lock root") lockfile.packages[""].dependencies["posthog-js"] = version;
      if (location === "lock install")
        lockfile.packages["node_modules/posthog-js"].version = version;
      assert.throws(() => assertAnalyticsDependencies(manifest, lockfile));
    });
  }
}
for (const location of ["lock root", "lock install"]) {
  test(`rejects a mismatched PostHog ${location} version`, () => {
    const { manifest, lockfile } = dependencyFixture();
    if (location === "lock root") lockfile.packages[""].dependencies["posthog-js"] = "1.430.2";
    else lockfile.packages["node_modules/posthog-js"].version = "1.430.2";
    assert.throws(() => assertAnalyticsDependencies(manifest, lockfile));
  });
}
for (const lockfile of [
  {},
  { packages: {} },
  { packages: { "": { dependencies: { "posthog-js": "1.427.2" } } } },
]) {
  test(`rejects missing PostHog lockfile entries ${JSON.stringify(lockfile)}`, () => {
    assert.throws(() => assertAnalyticsDependencies(dependencyFixture().manifest, lockfile));
  });
}
test("rejects missing manifest dependencies", () => {
  assert.throws(() => assertAnalyticsDependencies({}, dependencyFixture().lockfile));
});
for (const name of ["@vercel/analytics", "@vercel/speed-insights"]) {
  test(`rejects the removed ${name} dependency`, () => {
    const { manifest, lockfile } = dependencyFixture();
    manifest.dependencies[name] = "1.0.0";
    assert.throws(() => assertAnalyticsDependencies(manifest, lockfile));
  });
}

test("route generation is a checked build and development prerequisite", () => {
  const scripts = JSON.parse(source("package.json")).scripts;

  assert.equal(scripts["sync:analytics-routes"], "node scripts/analytics-routes.mjs");
  assert.equal(scripts["check:analytics-routes"], "node scripts/analytics-routes.mjs --check");
  assert.match(scripts.build, /^npm run check:analytics-routes && /u);
  assert.match(scripts.dev, /^npm run check:analytics-routes && /u);
});

test("instrumentation-client is the only analytics initializer and loads PostHog dynamically", () => {
  const instrumentation = source("src/instrumentation-client.ts");
  const analytics = source("src/lib/analytics.ts");
  const sourceFiles = walk(join(webRoot, "src")).filter((file) => /\.(?:ts|tsx)$/u.test(file));
  const initCallers = sourceFiles.filter((file) =>
    /\binitializeAnalytics\(\)/u.test(readFileSync(file, "utf8")),
  );

  assert.match(instrumentation, /void initializeAnalytics\(\)/u);
  assert.deepEqual(
    initCallers.map((file) => file.slice(webRoot.length + 1)),
    ["src/instrumentation-client.ts"],
  );
  assert.match(analytics, /import\("posthog-js"\)/u);
  assert.match(analytics, /process\.env\.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN/u);
  assert.match(analytics, /process\.env\.NEXT_PUBLIC_POSTHOG_HOST/u);
  assert.match(analytics, /process\.env\.NEXT_PUBLIC_POSTHOG_UI_HOST/u);
});

test("committed pathname changes emit one pageview through the shared layout", () => {
  const component = source("src/components/analytics-pageview.tsx");
  const layout = source("src/app/layout.tsx");

  assert.match(component, /usePathname\(\)/u);
  assert.match(component, /useEffect/u);
  assert.match(component, /lastPathname/u);
  assert.match(component, /capturePageview\(pathname\)/u);
  assert.match(layout, /<AnalyticsPageview\s*\/>/u);
  assert.doesNotMatch(layout, /@vercel\/analytics|@vercel\/speed-insights/u);
});

test("tracked links validate explicit CTA ids and placements at activation time", () => {
  const trackedLink = source("src/components/tracked-link.tsx");

  assert.match(trackedLink, /usePathname\(\)/u);
  assert.match(trackedLink, /captureCta\(pathname, ctaId, placement\)/u);
  assert.match(trackedLink, /data-analytics-cta/u);
  assert.match(trackedLink, /data-analytics-placement/u);
});

test("the cookieless envelope keeps the fields PostHog's server hash requires", () => {
  const contract = source("src/lib/analytics-contract.ts");

  // PostHog's cookieless server-hash ingestion step reads $raw_user_agent and
  // $host straight off event.properties and drops the event — with a
  // cookieless_missing_user_agent / cookieless_missing_host ingestion warning
  // and zero rows ingested — if either is absent. posthog-js attaches both by
  // default; before_send must require and forward them, not silently strip
  // them. Regression guard: if these keys ever disappear from before_send (or
  // the comment explaining why they're there), every cookieless event on
  // Drydock drops with no PostHog-side error beyond the ingestion warning.
  assert.match(contract, /\$raw_user_agent/u);
  assert.match(contract, /\$host/u);
  assert.match(contract, /cookieless_missing_user_agent|cookieless server-hash/u);
});

test("all approved Drydock CTA families have exact annotations", () => {
  const header = source("src/components/site-header.tsx");
  const buttons = source("src/components/cta-buttons.tsx");
  const hero = source("src/components/hero.tsx");
  const comparison = source("src/components/comparison-page.tsx");
  const getStarted = source("src/components/get-started.tsx");
  const footer = source("src/components/footer.tsx");

  const headerNav = source("src/components/header-nav.tsx");
  assert.match(header, /<HeaderNavLinks showCompare=\{!docs\} \/>/u);
  assert.match(headerNav, /ctaId="docs_root"\s+placement="header"/u);
  assert.match(headerNav, /ctaId="github_repository"\s+placement="header"/u);
  assert.match(buttons, /placement: "hero" \| "comparison"/u);
  assert.match(buttons, /ctaId="github_repository"\s+placement=\{placement\}/u);
  assert.match(buttons, /ctaId="docs_root"\s+placement=\{placement\}/u);
  assert.match(hero, /<CtaButtons[^>]*placement="hero"/u);
  assert.match(comparison, /<CtaButtons[^>]*placement="comparison"/u);
  assert.match(getStarted, /captureCta\(pathname, "install_tab", "get_started"\)/u);
  assert.match(getStarted, /captureCta\(pathname, `install_\$\{preset\}`, "get_started"\)/u);
  assert.match(getStarted, /ctaId="docs_security"\s+placement="get_started"/u);
  assert.match(footer, /ctaId: "docs_root"/u);
  assert.match(footer, /ctaId: "github_repository"/u);
  assert.match(footer, /ctaId="community_discord"\s+placement="footer"/u);
});

test("a tab choice reports install_tab and never an install", () => {
  const getStarted = source("src/components/get-started.tsx");
  const activate = getStarted.match(/const activatePreset = [\s\S]*?\n {2}\};/u)?.[0] ?? "";

  assert.match(activate, /if \(id !== preset\)[\s\S]*captureCta\(pathname, "install_tab"/u);
  assert.match(activate, /\.focus\(\)/u);
  assert.doesNotMatch(activate, /install_(?!tab\b)/u);
});

test("installs are reported once per preset from a snippet copy, without touching the clipboard", () => {
  const getStarted = source("src/components/get-started.tsx");
  const handler = getStarted.match(/const reportInstallCopy = [\s\S]*?\n {2}\};/u)?.[0] ?? "";

  assert.match(handler, /window\.getSelection\(\)\?\.toString\(\)/u);
  assert.match(
    handler,
    /isInstallCopy\(window\.getSelection\(\)\?\.toString\(\), SITE_CONFIG\.dockerImage\)/u,
  );
  assert.match(handler, /\.has\(preset\)/u);
  assert.match(handler, /\.add\(preset\)/u);
  assert.doesNotMatch(handler, /preventDefault|clipboardData|navigator\.clipboard/u);
  assert.match(
    getStarted,
    /<div onCopy=\{reportInstallCopy\}>\s*\{preset === "quick" \? <QuickSnippet \/> : <SecureSnippet \/>\}\s*<\/div>/u,
  );
});

test("shell prompts in command snippets are not selectable", () => {
  for (const path of ["src/components/get-started.tsx", "src/components/docker-run-snippet.tsx"]) {
    const component = source(path);
    const prompts = [...component.matchAll(/<span className="([^"]*)">\$ ?<\/span>/gu)];

    assert.equal(prompts.length, 1, path);
    assert.match(prompts[0][1], /(?:^| )select-none(?: |$)/u, path);
    // The space belongs to the prompt, so a copy starts at "docker".
    assert.match(prompts[0][0], />\$ <\/span>$/u, path);
  }
});

test("docs header variant is bare; marketing header keeps Compare, theme toggle and search-free nav", () => {
  const header = source("src/components/site-header.tsx");
  const headerNav = source("src/components/header-nav.tsx");
  const mobile = source("src/components/mobile-navigation.tsx");
  const docsShell = source("src/components/docs-shell.tsx");
  const marketingShell = source("src/components/marketing-shell.tsx");

  // Docs header: logo, Docs, GitHub only. No Compare, search triggers or theme toggle.
  assert.match(docsShell, /<SiteHeader[^>]*variant="docs"/u);
  assert.match(header, /const docs = variant === "docs"/u);
  assert.match(header, /\{!docs && <ThemeToggle \/>\}/u);
  assert.match(header, /showCompare=\{!docs\}/u);
  assert.doesNotMatch(header, /SearchTrigger/u);
  assert.match(headerNav, /showCompare = true/u);
  assert.match(headerNav, /\{showCompare && \(/u);
  assert.match(
    mobile,
    /variant === "docs" \? LINKS\.filter\(\(\{ href \}\) => href !== "\/compare"\)/u,
  );

  // Search and theme move into the docs sidebar; the sidebar search stays enabled.
  assert.doesNotMatch(docsShell, /searchToggle=\{\{ enabled: false \}\}/u);
  assert.match(docsShell, /footer:[\s\S]*<ThemeToggle \/>/u);

  // Marketing: default variant keeps Compare in the header and mobile menu.
  assert.match(marketingShell, /<SiteHeader \/>/u);
  assert.match(header, /variant = "marketing"/u);
  assert.match(mobile, /\{ href: "\/compare", label: "Compare"/u);
});

test("the footer tells visitors what analytics records", () => {
  const footer = source("src/components/footer.tsx")
    .replaceAll("&apos;", "'")
    .replace(/\s+/gu, " ");

  assert.ok(
    footer.includes(
      "This site uses PostHog analytics to record page views and exits, page speed, install tab switches, install command copies and clicks on some docs, GitHub and Discord links, each with the page path and referring domain. To count daily visitors, PostHog hashes your IP address and browser's user agent with a salt that changes every day, and doesn't keep either one with the event. There are no analytics cookies, and nothing's sent if your browser has Do Not Track or Global Privacy Control turned on.",
    ),
  );
});
