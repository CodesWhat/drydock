/**
 * lastmod for a docs URL: the git commit date of its source mdx when the build found
 * one, otherwise the build time (a page we can't date is still no older than the build).
 */
export function resolveLastModified(
  url: string,
  docsLastmod: Readonly<Record<string, string>>,
  builtAt: string,
): Date {
  return new Date(docsLastmod[url] ?? builtAt);
}
