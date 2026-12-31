#!/usr/bin/env node

import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { generateChangelogPages } from "./changelog-pages.mjs";
import { rewriteDocsFileForVersion } from "./docs-link-rewriter.mjs";
import { versions } from "./docs-versions.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const webRoot = join(scriptDir, "..");
const repoRoot = join(webRoot, "..", "..");

const targetDir = join(webRoot, "content", "docs");
const tmpDir = join(webRoot, "content", "docs.tmp");

// Resolve changelog path — DD_CHANGELOG_PATH overrides the default so a sibling
// site that doesn't have a root CHANGELOG.md can still use this script.
const changelogPath = process.env.DD_CHANGELOG_PATH ?? join(repoRoot, "CHANGELOG.md");

// Changelog pages are generated from the root file for the active docs version.
const changelogPages = existsSync(changelogPath)
  ? await generateChangelogPages(readFileSync(changelogPath, "utf8"), versions[0].slug)
  : null;
if (changelogPages === null) {
  console.warn(`No CHANGELOG.md at ${changelogPath}; skipping changelog generation`);
}

function rewriteDocsLinksInDirectory(dir, versionSlug, rootDir = dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const target = join(dir, entry.name);
    if (entry.isDirectory()) {
      rewriteDocsLinksInDirectory(target, versionSlug, rootDir);
      continue;
    }
    if (!entry.isFile() || !/\.(md|mdx)$/.test(entry.name)) {
      continue;
    }

    const before = readFileSync(target, "utf8");
    const relativePath = relative(rootDir, target);
    const after = rewriteDocsFileForVersion(relativePath, before, versionSlug);
    if (after !== before) {
      writeFileSync(target, after);
    }
  }
}

// Build into a temp directory so a mid-run crash can't leave a blank docs site.
if (existsSync(tmpDir)) {
  rmSync(tmpDir, { recursive: true, force: true });
}
mkdirSync(tmpDir, { recursive: true });

// Copy each version as a subfolder with root: true meta.json
for (const ver of versions) {
  const sourceDir = join(repoRoot, "content", "docs", ver.source);
  if (!existsSync(sourceDir)) {
    console.error(`Missing docs source: ${sourceDir}`);
    process.exit(1);
  }

  const dest = join(tmpDir, ver.slug);
  cpSync(sourceDir, dest, { force: true, recursive: true });

  // Override meta.json with root folder config for sidebar tabs
  const existingMeta = JSON.parse(readFileSync(join(dest, "meta.json"), "utf8"));
  writeFileSync(
    join(dest, "meta.json"),
    JSON.stringify({ ...existingMeta, title: ver.title, root: true }, null, 2),
  );

  rewriteDocsLinksInDirectory(dest, ver.slug);

  console.log(`Synced ${ver.source} -> ${dest} (root folder: ${ver.title})`);
}

// Only the active docs version gets generated changelog pages.
if (changelogPages !== null) {
  const changelogDir = join(tmpDir, versions[0].slug, "changelog");
  mkdirSync(changelogDir, { recursive: true });
  for (const [filename, content] of changelogPages) {
    writeFileSync(join(changelogDir, filename), content);
  }
}

// Write top-level meta.json listing version folders
writeFileSync(
  join(tmpDir, "meta.json"),
  JSON.stringify(
    {
      title: "Documentation",
      pages: versions.map((v) => v.slug),
    },
    null,
    2,
  ),
);

// Atomic swap: rename the fully-built temp dir into place.
// The empty-target window is reduced to a single OS rename.
if (existsSync(targetDir)) {
  rmSync(targetDir, { recursive: true, force: true });
}
renameSync(tmpDir, targetDir);

console.log("Docs sync complete");
