import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { generateChangelogPages } from "./changelog-pages.mjs";
import { headingSlugsForSource } from "./docs-anchors.mjs";

const docsVersion = "v1.10";
const basePath = `/docs/${docsVersion}/changelog`;
const markdown = `# Changelog

<!-- This stays private. -->

## [Unreleased]

### Fixed

Upcoming work.

## [1.10.0-rc.2] - 2026-12-30

### Fixed

Current candidate.

\`\`\`md
## [99.5.0]
\`\`\`

## [1.9.1] - 2026-12-29

### Fixed

Older patch. See [DEPRECATIONS.md](./DEPRECATIONS.md).

## [1.9.0] — 2026-12-27

### Fixed

Older stable. See [updating](/docs/updates).

## [1.8.2]

### Fixed {#last-fix}

Older maintenance.

[Unreleased]: https://example.com/unreleased
[1.10.0-rc.2]: https://example.com/rc2
[1.9.1]: https://example.com/191
[1.9.0]: https://example.com/190
`;

function mdxBody(mdx) {
  return mdx.replace(/^---\n[\s\S]*?\n---\n/u, "");
}

function redirectDestinations(mdx) {
  const match = /<ChangelogAnchorRedirect destinations=\{(.+)\} \/>/u.exec(mdx);
  return match ? JSON.parse(match[1]) : {};
}

test("shows Unreleased and the latest release line on the existing changelog route", async () => {
  const pages = await generateChangelogPages(markdown, docsVersion);
  const main = pages.get("index.mdx");

  assert.deepEqual([...pages.keys()].sort(), ["index.mdx", "v1.8.mdx", "v1.9.mdx"]);
  assert.match(main, /^## \[Unreleased\]/mu);
  assert.match(main, /^## \[1\.10\.0-rc\.2\]/mu);
  assert.match(main, /^## \[99\.5\.0\]$/mu); // Inside the code sample, not a release.
  assert.doesNotMatch(main, /^## \[1\.(?:8|9)\./mu);
  assert.doesNotMatch(main, /This stays private/u);
  assert.ok(main.includes(`[v1.9](${basePath}/v1.9)`));
  assert.ok(main.includes(`[v1.8](${basePath}/v1.8)`));

  const previous = pages.get("v1.9.mdx");
  assert.ok(previous.includes(`[Back to the changelog](${basePath})`));
  assert.match(previous, /^## \[1\.9\.0\]/mu);
  assert.match(previous, /^## \[1\.9\.1\]/mu);
  assert.match(previous, /^\[1\.9\.1\]: https:\/\/example\.com\/191$/mu);
  assert.ok(previous.includes(`[DEPRECATIONS.md](/docs/${docsVersion}/deprecations)`));
  assert.ok(previous.includes(`[updating](/docs/${docsVersion}/updates)`));
});

test("keeps previous release and subsection fragments, including duplicate heading suffixes", async () => {
  const pages = await generateChangelogPages(markdown, docsVersion);
  const latest = pages.get("index.mdx");
  const older = pages.get("v1.9.mdx");
  const oldest = pages.get("v1.8.mdx");

  assert.deepEqual(await headingSlugsForSource(mdxBody(latest)), [
    "unreleased",
    "fixed",
    "1100-rc2---2026-12-30",
    "fixed-1",
  ]);
  assert.deepEqual(redirectDestinations(latest), {
    [`${basePath}/v1.9`]: ["191---2026-12-29", "fixed-2", "190--2026-12-27", "fixed-3"],
    [`${basePath}/v1.8`]: ["182", "last-fix"],
  });
  assert.deepEqual(
    await headingSlugsForSource(mdxBody(older)),
    redirectDestinations(latest)[`${basePath}/v1.9`],
  );
  assert.deepEqual(
    await headingSlugsForSource(mdxBody(oldest)),
    redirectDestinations(latest)[`${basePath}/v1.8`],
  );
});

test("leaves a changelog with no archived line on a single page", async () => {
  const pages = await generateChangelogPages(
    "# Changelog\n\n## [Unreleased]\n\nNext.\n",
    docsVersion,
  );
  assert.deepEqual([...pages.keys()], ["index.mdx"]);
  assert.match(pages.get("index.mdx"), /Next\./u);
  assert.doesNotMatch(pages.get("index.mdx"), /ChangelogAnchorRedirect/u);
});

test("keeps every heading from the complete changelog reachable across the split pages", async () => {
  const source = readFileSync(new URL("../../../CHANGELOG.md", import.meta.url), "utf8");
  const original = await headingSlugsForSource(
    source
      .replace(/^# Changelog\n/u, "")
      .replace(/<!--[\s\S]*?-->/gu, "")
      .replace(/\n{3,}/g, "\n\n"),
  );
  const pages = await generateChangelogPages(source, docsVersion);
  const main = pages.get("index.mdx");
  const redirect = redirectDestinations(main);
  const all = [];

  for (const [file, mdx] of pages) {
    const ids = await headingSlugsForSource(mdxBody(mdx));
    if (file !== "index.mdx") {
      assert.deepEqual(ids, redirect[`${basePath}/${file.replace(/\.mdx$/u, "")}`]);
    }
    all.push(...ids);
  }

  assert.deepEqual(all.sort(), original.sort());
});
