import type { Metadata } from "next";
import type { ReactNode } from "react";
import { ComparisonPage, type ComparisonRow, type Highlight } from "@/components/comparison-page";
import { BASE_URL, SITE_CONFIG } from "@/lib/site-config";
import { buildComparisonJsonLd } from "@/lib/structured-data";

type ComparisonMetadataConfig = {
  slug: string;
  title: string;
  description: string;
  keywords: string[];
  openGraphDescription?: string;
  twitterDescription?: string;
};

export type ComparisonRouteConfig = {
  slug: string;
  metadataTitle: string;
  metadataDescription: string;
  metadataKeywords: string[];
  openGraphDescription?: string;
  twitterDescription?: string;
  competitorName: string;
  heroTitle: string;
  heroDescription: ReactNode;
  heroNotes?: ReactNode;
  comparisonData: ComparisonRow[];
  highlights: Highlight[];
  migrationTitle: string;
  migrationDescription: string;
  checked: { label: string; href: string };
  jsonLdName: string;
};

export function buildComparisonMetadata({
  slug,
  title,
  description,
  keywords,
  openGraphDescription = description,
  twitterDescription = description,
}: ComparisonMetadataConfig): Metadata {
  return {
    // absolute: comparison titles already carry the brand ("X vs Drydock …");
    // opt out of the root "%s | Drydock" template.
    title: { absolute: title },
    description,
    keywords,
    openGraph: {
      title,
      description: openGraphDescription,
      url: `${BASE_URL}/compare/${slug}`,
      siteName: SITE_CONFIG.name,
      locale: SITE_CONFIG.locale,
      type: "website",
      images: [{ url: SITE_CONFIG.ogImage, width: 1200, height: 630, alt: title }],
    },
    twitter: {
      card: "summary_large_image",
      title,
      description: twitterDescription,
      creator: SITE_CONFIG.twitterCreator,
      images: [SITE_CONFIG.ogImage],
    },
    alternates: {
      canonical: `${BASE_URL}/compare/${slug}`,
    },
  };
}

export function createComparisonRoute(config: ComparisonRouteConfig) {
  const metadata = buildComparisonMetadata({
    slug: config.slug,
    title: config.metadataTitle,
    description: config.metadataDescription,
    keywords: config.metadataKeywords,
    openGraphDescription: config.openGraphDescription,
    twitterDescription: config.twitterDescription,
  });

  // biome-ignore lint/correctness/noComponentHookFactories: each page module calls this once at module scope, so RoutePage keeps a stable identity
  function RoutePage() {
    return (
      <ComparisonPage
        competitorName={config.competitorName}
        heroTitle={config.heroTitle}
        heroDescription={config.heroDescription}
        heroNotes={config.heroNotes}
        comparisonData={config.comparisonData}
        highlights={config.highlights}
        migrationTitle={config.migrationTitle}
        migrationDescription={config.migrationDescription}
        checked={config.checked}
        jsonLd={buildComparisonJsonLd({
          slug: config.slug,
          name: config.jsonLdName,
          description: config.metadataDescription,
          competitorName: config.competitorName,
        })}
      />
    );
  }

  return { metadata, RoutePage };
}

export function row(
  feature: string,
  competitor: string,
  self: string,
  verdict: ComparisonRow["verdict"],
): ComparisonRow {
  return { feature, competitor, self, verdict };
}

export function highlight(title: string, description: string): Highlight {
  return { title, description };
}

function parsePipeTableRows(table: string): string[][] {
  return table
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.split("|").map((part) => part.trim()));
}

export function rowsFromPipeTable(table: string): ComparisonRow[] {
  return parsePipeTableRows(table).map((columns, index) => {
    if (columns.length !== 4) {
      throw new Error(`Invalid comparison row at line ${index + 1}: expected 4 columns`);
    }

    const [feature, competitor, self, verdict] = columns;
    if (verdict !== "self" && verdict !== "competitor" && verdict !== "tie") {
      throw new Error(`Invalid verdict at line ${index + 1}: ${verdict}`);
    }

    return row(feature, competitor, self, verdict);
  });
}

export function highlightsFromPipeTable(table: string): Highlight[] {
  return parsePipeTableRows(table).map((columns, index) => {
    if (columns.length !== 2) {
      throw new Error(`Invalid highlight row at line ${index + 1}: expected 2 columns`);
    }

    const [title, description] = columns;
    return highlight(title, description);
  });
}
