/**
 * lastmod for a docs URL: the git commit date of its source mdx when the build found
 * one, otherwise undefined so the sitemap leaves lastmod out. A page we can't date is
 * not stamped with the build time, because that would move every URL on every deploy.
 */
export function resolveLastModified(
  url: string,
  docsLastmod: Readonly<Record<string, string>>,
): Date | undefined {
  const date = docsLastmod[url];
  return date ? new Date(date) : undefined;
}
