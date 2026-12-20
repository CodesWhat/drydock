const VERSIONED_DOCS_TARGET_RE = /^\/docs\/v\d+(?:\.\d+)?(?:\/|#|$)/;
const DOCS_LINK_TARGET_RE =
  /(?<prefix>\]\(|href=["']|src=["'])(?<target>\/docs(?:[/#][^)"'\s]*)?)/g;

function shouldRewriteDocsTarget(target) {
  if (target === "/docs/assets" || target.startsWith("/docs/assets/")) {
    return false;
  }
  return !VERSIONED_DOCS_TARGET_RE.test(target);
}

export function rewriteDocsLinksForVersion(content, versionSlug) {
  return content.replace(DOCS_LINK_TARGET_RE, (match, prefix, target) => {
    if (!shouldRewriteDocsTarget(target)) {
      return match;
    }

    if (target === "/docs") {
      return `${prefix}/docs/${versionSlug}`;
    }

    return `${prefix}/docs/${versionSlug}${target.slice("/docs".length)}`;
  });
}

export function rewriteChangelogLinksForVersion(content, versionSlug) {
  const deprecationsTarget = `/docs/${versionSlug}/deprecations`;
  return content
    .replace(
      /\[DEPRECATIONS\.md\]\(\.\/DEPRECATIONS\.md\)/g,
      `[DEPRECATIONS.md](${deprecationsTarget})`,
    )
    .replace(/`DEPRECATIONS\.md`/g, `[deprecations](${deprecationsTarget})`);
}

// Both separators, because callers build the path with node:path.relative,
// which emits the host separator. Matching only `/` would silently skip the
// changelog rewrite on Windows. Accepting both here beats normalizing the
// path at the boundary: a `sep`-based normalization is a no-op on POSIX, so
// the test covering it would never actually exercise anything on CI.
const CHANGELOG_FILE_RE = /(^|[/\\])changelog[/\\]index\.mdx?$/;

// Applies both rewriters to a single synced doc file, keyed off its path
// relative to the version's docs root. The root CHANGELOG.md source (and the
// currently-generated changelog) use relative `./DEPRECATIONS.md` links,
// which is also what got committed verbatim into the frozen
// content/docs/v1.x/changelog/index.mdx snapshots when each version was
// archived -- rewriteDocsLinksForVersion only rewrites absolute `/docs/...`
// targets, so those relative links never got fixed. Scoping this to
// changelog files (rather than running rewriteChangelogLinksForVersion over
// every doc file) keeps the archived, deliberately-historical snapshots from
// being touched anywhere a `DEPRECATIONS.md` mention isn't actually a
// changelog link.
export function rewriteDocsFileForVersion(relativePath, content, versionSlug) {
  const withChangelogLinksFixed = CHANGELOG_FILE_RE.test(relativePath)
    ? rewriteChangelogLinksForVersion(content, versionSlug)
    : versionSlug === "v1.8"
      ? updateInstallExamples(relativePath.replaceAll("\\", "/"), content)
      : content;
  return rewriteDocsLinksForVersion(withChangelogLinksFixed, versionSlug);
}

// The GA snapshot contains RC18 install commands. Correct the generated
// pages only so the archived source still matches the signed v1.8.0 tag.
const installTag = "1.8.1";

function updateInstallExamples(path, content) {
  if (path === "updates/index.mdx") {
    return content.replace(
      /^<Callout type="warn">\*\*Current release status:\*\* .*?<\/Callout>$/m,
      `<Callout type="info">**v1.8.0 shipped December 7, 2026.** [v${installTag}](https://github.com/CodesWhat/drydock/releases/tag/v${installTag}) includes dependency security fixes. The candidate notes below describe earlier builds.</Callout>`,
    );
  }
  let result = content.replaceAll(
    "codeswhat/drydock:1.8.0-rc.18",
    `codeswhat/drydock:${installTag}`,
  );
  if (path === "index.mdx" || path === "quickstart/index.mdx") {
    result = result.replace(
      /^<Callout type="warn">\*\*v1\.8\.0-rc\.18 .*?Stop Drydock/m,
      `<Callout type="warn">**These examples pin v${installTag}.** Stop Drydock`,
    );
  }
  if (path === "quickstart/index.mdx") {
    const start = result.indexOf("| `1.8.0-rc.18` |");
    const end = result.indexOf('<Callout type="warn">Authentication', start);
    if (start >= 0 && end > start) {
      result =
        result.slice(0, start) +
        [
          `| \`${installTag}\` | Exact release used in these examples |`,
          "| `1.8` | Rolling stable release on the 1.8 line |",
          "| `1` | Rolling stable release on the 1.x line |",
          "| `latest` | Most recent stable release |",
          "| `1.8-rc` | Rolling 1.8 test candidate |",
          "",
          "Pin the exact version for reproducible deployments. Include it when reporting a regression.",
          "",
          "",
        ].join("\n") +
        result.slice(end);
    }
  }
  return result;
}
