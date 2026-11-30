import type { MetadataRoute } from "next";
import { ADVISORIES } from "@/lib/advisories";
import { getComparisonRouteSlugs } from "@/lib/comparison-route-data";
import generated from "@/lib/seo-generated.json";
import { resolveLastModified } from "@/lib/seo-lastmod";
import { BASE_URL, DOCS_ROOT } from "@/lib/site-config";
import { source } from "@/lib/source";

// Only the current docs version is listed. Archived versions stay reachable
// but are not submitted, so they don't compete with the current pages. lastModified
// comes from the build-time manifest (scripts/seo-artifacts.mjs): the git commit date
// of each page's source mdx, or the build time when git history isn't available.
const isCurrentDocsPage = (url: string) => url === DOCS_ROOT || url.startsWith(`${DOCS_ROOT}/`);

export default function sitemap(): MetadataRoute.Sitemap {
  const docPages = source
    .getPages()
    .filter((page) => isCurrentDocsPage(page.url))
    .map((page) => ({
      url: `${BASE_URL}${page.url}`,
      lastModified: resolveLastModified(page.url, generated.docsLastmod, generated.builtAt),
    }));

  const comparePages = getComparisonRouteSlugs().map((slug) => ({
    url: `${BASE_URL}/compare/${slug}`,
  }));

  return [
    { url: BASE_URL },
    { url: `${BASE_URL}/compare` },
    ...comparePages,
    { url: `${BASE_URL}/security` },
    ...ADVISORIES.map((advisory) => ({
      url: `${BASE_URL}/security/${advisory.slug}`,
      lastModified: new Date(advisory.dateModified),
    })),
    ...docPages,
  ];
}
