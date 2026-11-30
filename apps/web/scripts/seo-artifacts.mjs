#!/usr/bin/env node

// Build-time SEO artifacts. Runs after sync-docs and writes two gitignored files:
//
//   src/lib/seo-generated.json  per-page docs lastmod (from git commit dates of the
//                               source mdx) plus the build time, which nothing reads.
//   public/llms-full.txt        the current docs version as one plain-text file.
//
// Both are produced here rather than at request time so the sitemap route and the
// static asset never touch the filesystem or git at runtime.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { versions } from "./docs-versions.mjs";

const MDX_FILE = /\.mdx?$/u;
const CHANGELOG_PATH = "CHANGELOG.md";

function unquote(value) {
  const trimmed = value.trim();
  const quote = trimmed[0];
  if ((quote === '"' || quote === "'") && trimmed.length > 1 && trimmed.endsWith(quote)) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Splits `---` frontmatter off an mdx file. Only title and description are read. */
export function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(text);
  if (!match) {
    return { title: "", description: "", body: text };
  }
  const fields = {};
  for (const line of match[1].split(/\r?\n/u)) {
    const field = /^(title|description):\s*(.*)$/u.exec(line);
    if (field) {
      fields[field[1]] = unquote(field[2]);
    }
  }
  return {
    title: fields.title ?? "",
    description: fields.description ?? "",
    body: text.slice(match[0].length),
  };
}

const FENCE = /^\s*(`{3,}|~{3,})/u;
const IMPORT_LINE = /^\s*import\s.+\sfrom\s+['"][^'"]+['"];?\s*$/u;
const JSX_COMMENT = /\{\/\*[\s\S]*?\*\/\}/gu;
const TAB_OPEN = /<Tab\s+value=(?:"([^"]*)"|'([^']*)')\s*>/gu;
const CALLOUT_OPEN = /<Callout(?:\s+[^>]*?)?>/gu;
const CALLOUT_TYPE = /\btype=(?:"([^"]*)"|'([^']*)')/u;
const ROOT_RELATIVE_LINK = /\]\((\/[^)\s]*)\)/gu;
const WRAPPER_TAG = /<\/?(?:Callout|Tabs?|Steps?)(?:\s[^>]*)?>/gu;

function calloutLabel(openTag) {
  const type = CALLOUT_TYPE.exec(openTag);
  const kind = (type?.[1] ?? type?.[2] ?? "info").toLowerCase();
  return kind === "warn" || kind === "warning" || kind === "error" ? "**Warning:** " : "**Note:** ";
}

/**
 * Turns docs mdx into readable plain markdown: drops import lines, JSX comments and the
 * fumadocs wrapper components, and keeps their content. Fenced code is left untouched.
 * With a baseUrl, root-relative markdown links become absolute so they work in a standalone file.
 */
export function cleanMdxForText(body, baseUrl = "") {
  const out = [];
  let fence = null;
  let blankRun = 0;

  for (const line of body.split(/\r?\n/u)) {
    const fenceMatch = FENCE.exec(line);
    if (fence) {
      out.push(line);
      if (fenceMatch && fenceMatch[1][0] === fence.char && fenceMatch[1].length >= fence.length) {
        fence = null;
      }
      continue;
    }
    if (fenceMatch) {
      fence = { char: fenceMatch[1][0], length: fenceMatch[1].length };
      blankRun = 0;
      out.push(line);
      continue;
    }
    if (IMPORT_LINE.test(line)) {
      continue;
    }

    const cleaned = line
      .replace(JSX_COMMENT, "")
      .replace(TAB_OPEN, (_tag, double, single) => `**${double ?? single}**\n\n`)
      .replace(CALLOUT_OPEN, (tag) => calloutLabel(tag))
      .replace(WRAPPER_TAG, "")
      .replace(ROOT_RELATIVE_LINK, (_link, path) => `](${baseUrl}${path})`);

    // A line that held only wrapper tags disappears; a blank line in the source stays.
    if (cleaned.trim() === "" && line.trim() !== "") {
      continue;
    }
    for (const piece of cleaned.split("\n")) {
      if (piece.trim() === "") {
        blankRun += 1;
        if (blankRun > 1) {
          continue;
        }
        out.push("");
      } else {
        blankRun = 0;
        out.push(piece.trimEnd());
      }
    }
  }

  return out.join("\n");
}

function listedPages(dir) {
  const metaPath = join(dir, "meta.json");
  if (!existsSync(metaPath)) {
    return [];
  }
  const meta = JSON.parse(readFileSync(metaPath, "utf8"));
  return Array.isArray(meta.pages)
    ? meta.pages.filter((name) => typeof name === "string" && !/^(?:---|\.\.\.|!|\[)/u.test(name))
    : [];
}

function walkDocs(dir, segments, found) {
  const entries = readdirSync(dir);
  const files = new Map(
    entries.filter((name) => MDX_FILE.test(name)).map((name) => [name.replace(MDX_FILE, ""), name]),
  );
  const folders = new Set(entries.filter((name) => statSync(join(dir, name)).isDirectory()));
  const listed = listedPages(dir);
  const rest = [...new Set([...files.keys(), ...folders])]
    .filter((name) => !listed.includes(name))
    .sort();
  const ordered = [
    ...(files.has("index") && !listed.includes("index") ? ["index"] : []),
    ...listed,
    ...rest.filter((name) => name !== "index" || listed.includes("index")),
  ];

  for (const name of new Set(ordered)) {
    if (files.has(name)) {
      found.push({
        file: join(dir, files.get(name)),
        segments: name === "index" ? segments : [...segments, name],
      });
    }
    if (folders.has(name)) {
      walkDocs(join(dir, name), [...segments, name], found);
    }
  }
}

/**
 * Reads a synced docs tree in sidebar order. The changelog is skipped: it is the whole
 * release history, not documentation, and would swamp the rest of the file.
 */
export function collectDocPages({ docsDir, baseUrl, urlPrefix }) {
  const found = [];
  walkDocs(docsDir, [], found);

  return found
    .filter(({ segments }) => segments[0] !== "changelog")
    .map(({ file, segments }) => {
      const parsed = parseFrontmatter(readFileSync(file, "utf8"));
      const fallbackTitle = (segments.at(-1) ?? "docs").replace(MDX_FILE, "");
      return {
        title: parsed.title || fallbackTitle,
        description: parsed.description,
        url: `${baseUrl}${urlPrefix}${segments.length ? `/${segments.join("/")}` : ""}`,
        body: cleanMdxForText(parsed.body, baseUrl),
      };
    });
}

/** Builds /llms-full.txt: a header, then every page as `# Title`, its URL and its text. */
export function buildLlmsFullTxt({ name, description, indexUrl, pages }) {
  const parts = [
    `# ${name}`,
    "",
    `> ${description}`,
    "",
    `Full text of the current documentation. Page index: ${indexUrl}`,
    "",
  ];
  for (const page of pages) {
    parts.push("---", "", `# ${page.title}`, "", `Source: ${page.url}`, "");
    if (page.description) {
      parts.push(`> ${page.description}`, "");
    }
    parts.push(page.body.trim(), "");
  }
  return parts.join("\n");
}

// A stalled remote must not hold the Vercel install step until the build limit.
const DEEPEN_TIMEOUT_MS = 120_000;

function git(repoRoot, args, { timeoutMs } = {}) {
  return execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
    ...(timeoutMs ? { timeout: timeoutMs, killSignal: "SIGKILL" } : {}),
  });
}

function docsUrlForSource(relativePath, urlPrefix) {
  const segments = relativePath.replace(MDX_FILE, "").split("/");
  if (segments.at(-1) === "index") {
    segments.pop();
  }
  return `${urlPrefix}${segments.length ? `/${segments.join("/")}` : ""}`;
}

/**
 * Fetches the full history into a shallow clone so collectDocsLastmod can trust it. Vercel's
 * git integration clones shallow, which would otherwise leave every docs URL undated.
 * Returns true when the repo has full history afterwards, false when it can't be deepened
 * (no git, no remote, offline, or the fetch stalls past timeoutMs), in which case lastmod
 * is simply left out.
 */
export function deepenShallowClone(repoRoot, { timeoutMs = DEEPEN_TIMEOUT_MS } = {}) {
  try {
    if (git(repoRoot, ["rev-parse", "--is-shallow-repository"]).trim() === "false") {
      return true;
    }
    git(repoRoot, ["fetch", "--quiet", "--unshallow"], { timeoutMs });
    return git(repoRoot, ["rev-parse", "--is-shallow-repository"]).trim() === "false";
  } catch {
    return false;
  }
}

/**
 * Maps each docs URL to the ISO date of the newest commit that touched its source mdx
 * (the changelog page takes CHANGELOG.md's date). Returns {} when git history can't be
 * trusted: not a checkout, git missing, or a shallow clone, where every file would report
 * the boundary commit. The sitemap leaves lastmod out for any URL not in the map.
 */
export function collectDocsLastmod({ repoRoot, sourceDir, urlPrefix }) {
  let log;
  try {
    if (git(repoRoot, ["rev-parse", "--is-shallow-repository"]).trim() !== "false") {
      return {};
    }
    log = git(repoRoot, [
      "log",
      "--name-only",
      "--format=%x00%cI",
      "--",
      sourceDir,
      CHANGELOG_PATH,
    ]);
  } catch {
    return {};
  }

  const lastmod = {};
  const prefix = `${sourceDir}/`;
  for (const chunk of log.split("\0")) {
    const [date, ...files] = chunk.split("\n");
    const parsed = Date.parse(date);
    if (Number.isNaN(parsed)) {
      continue;
    }
    const iso = new Date(parsed).toISOString();
    for (const file of files.filter(Boolean)) {
      let url = null;
      if (file === CHANGELOG_PATH) {
        url = `${urlPrefix}/changelog`;
      } else if (file.startsWith(prefix) && MDX_FILE.test(file)) {
        url = docsUrlForSource(file.slice(prefix.length), urlPrefix);
      }
      // The log runs newest first, so the first sighting of a file is its last change.
      if (url && !(url in lastmod)) {
        lastmod[url] = iso;
      }
    }
  }
  return lastmod;
}

export function generateSeoArtifacts({
  webRoot,
  repoRoot,
  version,
  baseUrl,
  site,
  now = new Date(),
  deepen = false,
}) {
  if (deepen) {
    deepenShallowClone(repoRoot);
  }
  const urlPrefix = `/docs/${version.slug}`;
  const docsLastmod = collectDocsLastmod({
    repoRoot,
    sourceDir: `content/docs/${version.source}`,
    urlPrefix,
  });
  const sorted = Object.fromEntries(
    Object.entries(docsLastmod).sort(([a], [b]) => a.localeCompare(b)),
  );

  const manifestPath = join(webRoot, "src", "lib", "seo-generated.json");
  mkdirSync(dirname(manifestPath), { recursive: true });
  writeFileSync(
    manifestPath,
    `${JSON.stringify({ builtAt: now.toISOString(), docsLastmod: sorted }, null, 2)}\n`,
  );

  const pages = collectDocPages({
    docsDir: join(webRoot, "content", "docs", version.slug),
    baseUrl,
    urlPrefix,
  });
  const publicDir = join(webRoot, "public");
  mkdirSync(publicDir, { recursive: true });
  writeFileSync(
    join(publicDir, "llms-full.txt"),
    buildLlmsFullTxt({
      name: site.name,
      description: site.description,
      indexUrl: `${baseUrl}/llms.txt`,
      pages,
    }),
  );

  return { pages: pages.length, lastmod: Object.keys(sorted).length };
}

async function run() {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const { BASE_URL, SITE_CONFIG } = await import("../src/lib/site-config.ts");
  const result = generateSeoArtifacts({
    webRoot: join(scriptDir, ".."),
    repoRoot: join(scriptDir, "..", "..", ".."),
    version: versions[0],
    baseUrl: BASE_URL,
    site: SITE_CONFIG,
    // Vercel's checkout is shallow; deepen it so docs pages get real dates in production.
    deepen: Boolean(process.env.VERCEL),
  });
  console.log(
    `Generated llms-full.txt (${result.pages} pages) and ${result.lastmod} docs lastmod dates`,
  );
  if (result.lastmod === 0) {
    console.warn(
      "No git history for docs lastmod; the sitemap will leave lastmod out of docs pages",
    );
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await run();
}
