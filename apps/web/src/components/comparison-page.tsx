// biome-ignore-all lint/a11y/noRedundantRoles: the stacked narrow layout changes the table's display, which can drop its roles.
// biome-ignore-all lint/a11y/useSemanticElements: the stacked narrow layout changes the table's display, which can drop its roles.
import { AlertTriangle, Check, X } from "lucide-react";
import { Fragment } from "react";
import { CtaButtons } from "@/components/cta-buttons";
import { DockerRunSnippet } from "@/components/docker-run-snippet";
import { JsonLd } from "@/components/json-ld";
import { MarketingShell } from "@/components/marketing-shell";
import { SITE_CONFIG } from "@/lib/site-config";

export type ComparisonRow = {
  feature: string;
  competitor: string;
  self: string;
  verdict: "self" | "competitor" | "tie";
};

export type Highlight = {
  title: string;
  description: string;
};

type Props = {
  competitorName: string;
  heroTitle: string;
  heroDescription: React.ReactNode;
  heroNotes?: React.ReactNode;
  comparisonData: ComparisonRow[];
  highlights: Highlight[];
  migrationTitle: string;
  migrationDescription: string;
  checked: { label: string; href: string };
  jsonLd: Record<string, unknown>;
};

function VerdictIcon({ row, side }: { row: ComparisonRow; side: "competitor" | "self" }) {
  // A tie has no winner, so neither side gets an icon. The spacer keeps the text aligned.
  if (row.verdict === "tie") {
    return <span aria-hidden="true" className="h-4 w-4 shrink-0" />;
  }
  if (row.verdict === side) {
    return (
      <>
        <Check aria-hidden="true" className="website-versus-better h-4 w-4 shrink-0" />
        <span className="sr-only">Better: </span>
      </>
    );
  }
  const answer = row[side];
  if (answer === "No" || answer === "None") {
    return <X aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--tx-sec)]" />;
  }
  return (
    <>
      <AlertTriangle aria-hidden="true" className="website-versus-behind h-4 w-4 shrink-0" />
      <span className="sr-only">Behind: </span>
    </>
  );
}

// Lets a narrow cell wrap after a slash or colon, so "Start/stop/restart" and
// "containers:control" aren't split inside a word.
function wordBreaks(text: string) {
  return text.split(/(?<=[/:])/).map((part) => (
    <Fragment key={part}>
      {part}
      <wbr />
    </Fragment>
  ));
}

export function ComparisonPage({
  competitorName,
  heroTitle,
  heroDescription,
  heroNotes,
  comparisonData,
  highlights,
  migrationTitle,
  migrationDescription,
  checked,
  jsonLd,
}: Props) {
  return (
    <>
      <JsonLd data={jsonLd} />
      <MarketingShell>
        {/* Hero */}
        <section className="px-4 pt-16 pb-8">
          <div className="mx-auto max-w-5xl">
            <h1 className="website-page-heading">{heroTitle}</h1>
            <div className="max-w-[65ch] text-lg text-[var(--tx-sec)]">{heroDescription}</div>
          </div>
        </section>

        {/* Comparison Table */}
        <section className="px-4 pb-16">
          <div className="mx-auto max-w-5xl">
            <h2 className="sr-only">Feature Comparison</h2>

            <section
              aria-label="Detailed feature comparison"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: This overflow region needs focus for keyboard scrolling.
              tabIndex={0}
              className="website-versus-scroll relative overflow-x-auto rounded-[4px] border border-[var(--dd-border-strong)] bg-[var(--dd-bg-card)]"
            >
              <table role="table" className="website-versus w-full min-w-[600px] text-sm">
                <thead role="rowgroup">
                  <tr role="row" className="border-b border-[var(--dd-border-strong)]">
                    <th
                      role="columnheader"
                      className="px-4 py-3 text-left font-semibold text-[var(--dd-text)] sm:px-6 dark:text-[var(--dd-text)]"
                    >
                      Feature
                    </th>
                    <th
                      role="columnheader"
                      className="px-4 py-3 text-left font-semibold text-[var(--tx-sec)] sm:px-6 dark:text-[var(--tx-sec)]"
                    >
                      {competitorName}
                    </th>
                    <th
                      role="columnheader"
                      className="px-4 py-3 text-left font-semibold text-[var(--dd-text)] sm:px-6 dark:text-[var(--dd-text)]"
                    >
                      Drydock
                    </th>
                  </tr>
                </thead>
                <tbody role="rowgroup">
                  {comparisonData.map((row, i) => (
                    <tr
                      key={row.feature}
                      role="row"
                      className={
                        i < comparisonData.length - 1
                          ? "border-b border-[var(--dd-border-strong)] border-[var(--dd-border-strong)]"
                          : ""
                      }
                    >
                      <th
                        scope="row"
                        role="rowheader"
                        className="text-left px-4 py-3 font-medium text-[var(--dd-text)] sm:px-6 dark:text-[var(--dd-text)]"
                      >
                        {row.feature}
                      </th>
                      <td
                        role="cell"
                        className="px-4 py-3 text-[var(--tx-sec)] sm:px-6 dark:text-[var(--tx-sec)]"
                      >
                        <span className="flex items-center gap-2">
                          <VerdictIcon row={row} side="competitor" />
                          <span>{wordBreaks(row.competitor)}</span>
                        </span>
                      </td>
                      <td role="cell" className="px-4 py-3 sm:px-6">
                        <span className="flex items-center gap-2 text-[var(--dd-text)] dark:text-[var(--dd-text)]">
                          <VerdictIcon row={row} side="self" />
                          <span>{wordBreaks(row.self)}</span>
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
            <p className="mt-3 text-xs text-[var(--tx-sec)]">
              Checked against{" "}
              <a
                href={checked.href}
                className="underline"
                target="_blank"
                rel="noopener noreferrer"
              >
                {checked.label}
              </a>
              , December 2026.
            </p>
          </div>
        </section>

        {/* Migration note */}
        <section className="px-4 pb-16">
          <div className="mx-auto max-w-5xl">
            <h2 className="mb-4 text-2xl font-bold tracking-tight text-[var(--dd-text)]">
              {migrationTitle}
            </h2>
            <div className="max-w-[65ch] space-y-4 wrap-anywhere text-[var(--tx-sec)]">
              {heroNotes}
              <p>{migrationDescription}</p>
            </div>
            <div className="mt-6 max-w-3xl">
              <DockerRunSnippet
                contentClassName="pt-4 pb-4"
                iconClassName="h-3.5 w-3.5"
                headerClassName="mb-2 flex items-center gap-2 text-neutral-400"
                label="Quick start"
              />
            </div>
          </div>
        </section>

        {/* Key Differentiators */}
        <section className="px-4 py-16">
          <div className="mx-auto max-w-5xl">
            <h2 className="mb-2 text-3xl font-bold tracking-tight text-[var(--dd-text)]">
              Key Differentiators
            </h2>
            <p className="mb-6 text-[var(--tx-sec)]">
              Where Drydock differs from {competitorName}.
            </p>
            <ul className="max-w-[65ch] list-disc space-y-4 pl-5 text-[var(--tx-sec)]">
              {highlights.map((item) => (
                <li key={item.title}>
                  <strong className="text-[var(--dd-text)]">{item.title}:</strong>{" "}
                  {item.description}
                </li>
              ))}
            </ul>
          </div>
        </section>

        {/* CTA */}
        <section className="px-4 py-16">
          <div className="mx-auto max-w-3xl text-center">
            <h2 className="mb-4 text-3xl font-bold tracking-tight text-[var(--dd-text)] sm:text-4xl dark:text-[var(--dd-text)]">
              {`Ready to try ${SITE_CONFIG.name}?`}
            </h2>
            <p className="mb-8 text-[var(--tx-sec)] dark:text-[var(--tx-sec)]">
              No SaaS subscription and no account.
            </p>

            <CtaButtons placement="comparison" />
          </div>
        </section>
      </MarketingShell>
    </>
  );
}
