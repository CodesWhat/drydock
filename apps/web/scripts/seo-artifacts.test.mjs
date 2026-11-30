import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import {
  buildLlmsFullTxt,
  cleanMdxForText,
  collectDocPages,
  collectDocsLastmod,
  deepenShallowClone,
  generateSeoArtifacts,
  parseFrontmatter,
} from "./seo-artifacts.mjs";

// A git hook (pre-push) exports GIT_DIR and friends, which would point every
// scratch-repo git call at the real checkout. Drop them so the tests behave the
// same under lefthook as they do from a plain shell.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("GIT_") && !name.startsWith("GIT_CONFIG")) {
    delete process.env[name];
  }
}

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function put(root, relativePath, content) {
  const target = join(root, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function git(cwd, args, env = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function commit(cwd, message, isoDate) {
  git(cwd, ["add", "-A"]);
  git(
    cwd,
    ["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", message],
    {
      GIT_AUTHOR_DATE: isoDate,
      GIT_COMMITTER_DATE: isoDate,
    },
  );
}

function initRepo(root) {
  git(root, ["init", "-q", "-b", "main"]);
}

const DOC = (title, body = "Body.") =>
  `---\ntitle: "${title}"\ndescription: "About ${title}."\n---\n\n${body}\n`;

test("parseFrontmatter reads quoted and bare values and returns the body", () => {
  const parsed = parseFrontmatter(
    `---\ntitle: "Quick start"\ndescription: 'Deploy it.'\nicon: bare\n---\n\nHello\n`,
  );
  assert.equal(parsed.title, "Quick start");
  assert.equal(parsed.description, "Deploy it.");
  assert.equal(parsed.body.trim(), "Hello");
});

test("parseFrontmatter tolerates a file with no frontmatter or a malformed quoted value", () => {
  assert.deepEqual(parseFrontmatter("Just text\n"), {
    title: "",
    description: "",
    body: "Just text\n",
  });
  assert.equal(parseFrontmatter('---\ntitle: "unterminated\n---\nx\n').title, '"unterminated');
});

test("cleanMdxForText drops imports, comments and wrapper tags but keeps content", () => {
  const input = [
    "import { Callout } from 'fumadocs-ui/components/callout';",
    "import { Tab, Tabs } from 'fumadocs-ui/components/tabs';",
    "",
    '<Callout type="warn">**Careful.** Back up first.</Callout>',
    "",
    '<Callout type="info">',
    "Plain note.",
    "</Callout>",
    "",
    '<Tabs items={["Docker", "Docker Compose"]}>',
    '<Tab value="Docker">',
    "",
    "```bash",
    "import nothing from 'here'",
    '<Tab value="kept inside a fence">',
    "```",
    "",
    "</Tab>",
    '<Tab value="Docker Compose">',
    "{/* a comment */}Compose text",
    "</Tab>",
    "</Tabs>",
    "",
    "<Steps>",
    "<Step>",
    "Do it.",
    "</Step>",
    "</Steps>",
    "",
    "A <SHA-256 hex> placeholder stays.",
  ].join("\n");

  const out = cleanMdxForText(input);

  assert.doesNotMatch(out, /^import \{/m);
  assert.doesNotMatch(out.replace(/```[\s\S]*?```/gu, ""), /<\/?(Callout|Tabs?|Steps?)\b/);
  assert.doesNotMatch(out, /a comment/);
  assert.match(out, /\*\*Warning:\*\* \*\*Careful\.\*\* Back up first\./);
  assert.match(out, /\*\*Note:\*\*\nPlain note\./);
  assert.match(out, /\*\*Docker\*\*/);
  assert.match(out, /\*\*Docker Compose\*\*\n\nCompose text/);
  // Fenced code is left alone, including lines that look like imports or tags.
  assert.match(out, /```bash\nimport nothing from 'here'\n<Tab value="kept inside a fence">\n```/);
  assert.match(out, /Do it\./);
  assert.match(out, /A <SHA-256 hex> placeholder stays\./);
  assert.doesNotMatch(out, /\n{3,}/);
});

test("cleanMdxForText makes root-relative links absolute outside fences only", () => {
  const out = cleanMdxForText(
    [
      "See [setup](/docs/v9/setup#x) and [site](https://other.test/a).",
      "```",
      "[kept](/docs/v9/raw)",
      "```",
    ].join("\n"),
    "https://example.test",
  );
  assert.match(out, /\[setup\]\(https:\/\/example\.test\/docs\/v9\/setup#x\)/);
  assert.match(out, /\[site\]\(https:\/\/other\.test\/a\)/);
  assert.match(out, /\[kept\]\(\/docs\/v9\/raw\)/);
  assert.equal(cleanMdxForText("[a](/x)"), "[a](/x)");
});

test("cleanMdxForText handles tilde fences, longer closing fences and error callouts", () => {
  const out = cleanMdxForText(
    [
      "~~~",
      '<Tab value="x">',
      "~~~",
      "````",
      "```",
      '<Tab value="y">',
      "````",
      '<Callout type="error">Bad</Callout>',
    ].join("\n"),
  );
  assert.match(out, /~~~\n<Tab value="x">\n~~~/);
  assert.match(out, /````\n```\n<Tab value="y">\n````/);
  assert.match(out, /\*\*Warning:\*\* Bad/);
});

test("collectDocPages orders by meta.json, with an unlisted index first, and skips the changelog", () => {
  const root = tempDir("seo-pages-");
  try {
    put(
      root,
      "meta.json",
      JSON.stringify({ pages: ["quickstart", "---Sep---", "guides", "missing", "changelog"] }),
    );
    put(root, "index.mdx", DOC("Home"));
    put(root, "zeta.mdx", DOC("Zeta"));
    put(root, "alpha.mdx", DOC("Alpha"));
    put(root, "quickstart.mdx", DOC("Quick start", "Run it."));
    put(root, "changelog/index.mdx", DOC("Changelog"));
    put(root, "guides/meta.json", JSON.stringify({ pages: ["second", "..."] }));
    put(root, "guides/index.mdx", DOC("Guides"));
    put(root, "guides/second.mdx", DOC("Second"));
    put(root, "guides/first.md", DOC("First"));
    put(root, "guides/notes.json", "{}");

    const pages = collectDocPages({
      docsDir: root,
      baseUrl: "https://example.test",
      urlPrefix: "/docs/v9",
    });

    assert.deepEqual(
      pages.map((p) => [p.title, p.url]),
      [
        ["Home", "https://example.test/docs/v9"],
        ["Quick start", "https://example.test/docs/v9/quickstart"],
        ["Guides", "https://example.test/docs/v9/guides"],
        ["Second", "https://example.test/docs/v9/guides/second"],
        ["First", "https://example.test/docs/v9/guides/first"],
        ["Alpha", "https://example.test/docs/v9/alpha"],
        ["Zeta", "https://example.test/docs/v9/zeta"],
      ],
    );
    assert.equal(pages[1].description, "About Quick start.");
    assert.equal(pages[1].body.trim(), "Run it.");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("collectDocPages falls back to the file name when a page has no title", () => {
  const root = tempDir("seo-pages-title-");
  try {
    put(root, "no-title.mdx", "Just a body.\n");
    const [page] = collectDocPages({
      docsDir: root,
      baseUrl: "https://example.test",
      urlPrefix: "/docs/v9",
    });
    assert.equal(page.title, "no-title");
    assert.equal(page.description, "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildLlmsFullTxt lays out the header and every page with its URL", () => {
  const text = buildLlmsFullTxt({
    name: "Drydock",
    description: "A description.",
    indexUrl: "https://example.test/llms.txt",
    pages: [
      {
        title: "One",
        url: "https://example.test/docs/v9/one",
        description: "First.",
        body: "\nBody one.\n",
      },
      { title: "Two", url: "https://example.test/docs/v9/two", description: "", body: "Body two." },
    ],
  });

  assert.equal(
    text,
    [
      "# Drydock",
      "",
      "> A description.",
      "",
      "Full text of the current documentation. Page index: https://example.test/llms.txt",
      "",
      "---",
      "",
      "# One",
      "",
      "Source: https://example.test/docs/v9/one",
      "",
      "> First.",
      "",
      "Body one.",
      "",
      "---",
      "",
      "# Two",
      "",
      "Source: https://example.test/docs/v9/two",
      "",
      "Body two.",
      "",
    ].join("\n"),
  );
});

test("collectDocsLastmod maps each docs url to the newest commit that touched its source", () => {
  const repo = tempDir("seo-lastmod-");
  try {
    initRepo(repo);
    put(repo, "content/docs/current/index.mdx", DOC("Home"));
    put(repo, "content/docs/current/guides/index.mdx", DOC("Guides"));
    put(repo, "content/docs/current/quickstart.mdx", DOC("Quick start"));
    put(repo, "CHANGELOG.md", "# Changelog\n");
    commit(repo, "first", "2026-01-01T00:00:00Z");
    put(repo, "content/docs/current/quickstart.mdx", DOC("Quick start", "Changed."));
    commit(repo, "second", "2026-02-02T00:00:00Z");
    put(repo, "CHANGELOG.md", "# Changelog\n\nmore\n");
    commit(repo, "third", "2026-03-03T00:00:00Z");

    const lastmod = collectDocsLastmod({
      repoRoot: repo,
      sourceDir: "content/docs/current",
      urlPrefix: "/docs/v9",
    });

    assert.deepEqual(lastmod, {
      "/docs/v9": "2026-01-01T00:00:00.000Z",
      "/docs/v9/guides": "2026-01-01T00:00:00.000Z",
      "/docs/v9/quickstart": "2026-02-02T00:00:00.000Z",
      "/docs/v9/changelog": "2026-03-03T00:00:00.000Z",
    });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("collectDocsLastmod returns nothing for a shallow clone, where dates would be wrong", () => {
  const origin = tempDir("seo-shallow-origin-");
  const parent = tempDir("seo-shallow-clone-");
  try {
    initRepo(origin);
    put(origin, "content/docs/current/index.mdx", DOC("Home"));
    commit(origin, "first", "2026-01-01T00:00:00Z");
    put(origin, "content/docs/current/index.mdx", DOC("Home", "Edit."));
    commit(origin, "second", "2026-02-02T00:00:00Z");
    const clone = join(parent, "clone");
    git(parent, ["clone", "-q", "--depth", "1", `file://${origin}`, clone]);

    assert.deepEqual(
      collectDocsLastmod({
        repoRoot: clone,
        sourceDir: "content/docs/current",
        urlPrefix: "/docs/v9",
      }),
      {},
    );
  } finally {
    rmSync(origin, { recursive: true, force: true });
    rmSync(parent, { recursive: true, force: true });
  }
});

test("deepenShallowClone fetches full history so a shallow build checkout gets real dates", () => {
  const origin = tempDir("seo-deepen-origin-");
  const parent = tempDir("seo-deepen-clone-");
  try {
    initRepo(origin);
    put(origin, "content/docs/current/index.mdx", DOC("Home"));
    put(origin, "content/docs/current/other.mdx", DOC("Other"));
    commit(origin, "first", "2026-01-01T00:00:00Z");
    put(origin, "content/docs/current/index.mdx", DOC("Home", "Edit."));
    commit(origin, "second", "2026-02-02T00:00:00Z");
    const clone = join(parent, "clone");
    git(parent, ["clone", "-q", "--depth", "1", `file://${origin}`, clone]);
    const options = { repoRoot: clone, sourceDir: "content/docs/current", urlPrefix: "/docs/v9" };

    assert.deepEqual(collectDocsLastmod(options), {});
    assert.equal(deepenShallowClone(clone), true);
    assert.deepEqual(collectDocsLastmod(options), {
      "/docs/v9": "2026-02-02T00:00:00.000Z",
      "/docs/v9/other": "2026-01-01T00:00:00.000Z",
    });
  } finally {
    rmSync(origin, { recursive: true, force: true });
    rmSync(parent, { recursive: true, force: true });
  }
});

test("deepenShallowClone leaves a full checkout alone and reports an unusable one", () => {
  const repo = tempDir("seo-deepen-full-");
  const dir = tempDir("seo-deepen-nogit-");
  try {
    initRepo(repo);
    put(repo, "a.txt", "a");
    commit(repo, "first", "2026-01-01T00:00:00Z");
    assert.equal(deepenShallowClone(repo), true);
    assert.equal(deepenShallowClone(dir), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deepenShallowClone gives up on a remote that never answers", async () => {
  const origin = tempDir("seo-deepen-hang-origin-");
  const parent = tempDir("seo-deepen-hang-clone-");
  // Accepts connections and never replies. The kernel completes the handshake, so this works
  // even while execFileSync blocks the event loop.
  const server = createServer(() => {});
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    initRepo(origin);
    put(origin, "a.txt", "a");
    commit(origin, "first", "2026-01-01T00:00:00Z");
    put(origin, "a.txt", "b");
    commit(origin, "second", "2026-02-02T00:00:00Z");
    const clone = join(parent, "clone");
    git(parent, ["clone", "-q", "--depth", "1", `file://${origin}`, clone]);
    git(clone, ["remote", "set-url", "origin", `git://127.0.0.1:${server.address().port}/repo`]);

    const started = Date.now();
    assert.equal(deepenShallowClone(clone, { timeoutMs: 500 }), false);
    assert.ok(Date.now() - started < 10_000, "the fetch should be cut off by the timeout");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(origin, { recursive: true, force: true });
    rmSync(parent, { recursive: true, force: true });
  }
});

test("the generator no longer describes a build-time lastmod fallback", () => {
  const source = readFileSync(new URL("./seo-artifacts.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /build time used as the fallback/u);
  assert.doesNotMatch(source, /use the build time/u);
  assert.doesNotMatch(source, /falls back to build time/u);
});

test("collectDocsLastmod returns nothing outside a git checkout", () => {
  const dir = tempDir("seo-nogit-");
  try {
    put(dir, "content/docs/current/index.mdx", DOC("Home"));
    assert.deepEqual(
      collectDocsLastmod({
        repoRoot: dir,
        sourceDir: "content/docs/current",
        urlPrefix: "/docs/v9",
      }),
      {},
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("generateSeoArtifacts writes the lastmod manifest and llms-full.txt", () => {
  const repo = tempDir("seo-generate-");
  try {
    initRepo(repo);
    put(repo, "content/docs/current/index.mdx", DOC("Home"));
    put(repo, "CHANGELOG.md", "# Changelog\n");
    commit(repo, "first", "2026-01-01T00:00:00Z");
    const webRoot = join(repo, "apps", "web");
    put(
      webRoot,
      "content/docs/v9/index.mdx",
      DOC("Home", "import { Callout } from 'x';\n\nWelcome."),
    );
    put(webRoot, "content/docs/v9/changelog/index.mdx", DOC("Changelog", "Huge."));
    mkdirSync(join(webRoot, "public"), { recursive: true });
    mkdirSync(join(webRoot, "src", "lib"), { recursive: true });

    const result = generateSeoArtifacts({
      webRoot,
      repoRoot: repo,
      version: { slug: "v9", source: "current" },
      baseUrl: "https://example.test",
      site: { name: "Drydock", description: "A description." },
      now: new Date("2026-04-04T00:00:00Z"),
    });

    const manifest = JSON.parse(readFileSync(join(webRoot, "src/lib/seo-generated.json"), "utf8"));
    assert.equal(manifest.builtAt, "2026-04-04T00:00:00.000Z");
    assert.equal(manifest.docsLastmod["/docs/v9"], "2026-01-01T00:00:00.000Z");
    assert.equal(result.pages, 1);

    const full = readFileSync(join(webRoot, "public/llms-full.txt"), "utf8");
    assert.match(full, /^# Drydock\n/);
    assert.match(full, /Source: https:\/\/example\.test\/docs\/v9\n/);
    assert.match(full, /Welcome\./);
    assert.doesNotMatch(full, /import \{ Callout/);
    assert.doesNotMatch(full, /Huge\./);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
