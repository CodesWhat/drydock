import { ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { ComparisonCellChip, ComparisonCellIcon } from "@/components/comparison-cell-icon";
import { COMPARISON_CELLS, type FeatureKey } from "@/lib/comparison-cells";
import { SITE_CONFIG } from "@/lib/site-config";

// Full comparison matrix for /compare. Each competitor row links to its
// dedicated deep-dive page. Cell values live in lib/comparison-cells.ts.

const FEATURES = [
  { key: "webui", label: "Web UI" },
  { key: "notifications", label: "Notify" },
  { key: "autoupdate", label: "Auto-update" },
  { key: "rollback", label: "Rollback" },
  { key: "vulnscan", label: "Vuln scan" },
  { key: "multiregistry", label: "Registries" },
  { key: "agents", label: "Agents" },
  { key: "maintained", label: "Maintained" },
  { key: "opensource", label: "Open source" },
] as const;

const TOOLS = [
  { name: SITE_CONFIG.name, slug: null, cells: COMPARISON_CELLS.drydock },
  { name: "Arcane", slug: "arcane", cells: COMPARISON_CELLS.arcane },
  { name: "Portainer", slug: "portainer", cells: COMPARISON_CELLS.portainer },
  { name: "Komodo", slug: "komodo", cells: COMPARISON_CELLS.komodo },
  { name: "Diun", slug: "diun", cells: COMPARISON_CELLS.diun },
  { name: "Dockge", slug: "dockge", cells: COMPARISON_CELLS.dockge },
  { name: "Dockhand", slug: "dockhand", cells: COMPARISON_CELLS.dockhand },
  { name: "Dozzle", slug: "dozzle", cells: COMPARISON_CELLS.dozzle },
  { name: "WUD", slug: "wud", cells: COMPARISON_CELLS.wud },
  { name: "Watchtower", slug: "watchtower", cells: COMPARISON_CELLS.watchtower },
  { name: "Ouroboros", slug: "ouroboros", cells: COMPARISON_CELLS.ouroboros },
] satisfies { name: string; slug: string | null; cells: Record<FeatureKey, unknown> }[];

const DEFINITIONS = [
  ["Notify", "Partial means only a few channel types, or paid only."],
  [
    "Rollback",
    "Yes means automatic when an update fails its health or stability check. Partial means only when the new container fails to create or start, or manual or limited in scope.",
  ],
  ["Registries", "Yes means an integration for each provider. Partial means generic credentials."],
  [
    "Agents",
    "Yes means a dedicated agent. Partial means a remote Docker API or full peer instances.",
  ],
  [
    "Portainer",
    "Judged on Community Edition, LTS. Its page says what needs Business Edition or the STS line.",
  ],
] as const;

const SCROLL_CN = "website-matrix-scroll relative overflow-x-auto";

export function CompareMatrix() {
  return (
    <div className="overflow-hidden rounded-[4px] border border-[var(--dd-border-strong)] bg-[var(--dd-bg-card)]">
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: The labelled overflow region needs keyboard focus for horizontal scrolling. */}
      <section className={SCROLL_CN} aria-label="Feature comparison" tabIndex={0}>
        <table className="w-full min-w-[860px] text-sm">
          <thead>
            <tr className="border-b border-[var(--dd-border-strong)]">
              <th className="website-matrix-sticky px-4 py-3 text-left text-xs font-medium uppercase tracking-wider text-[var(--tx-sec)] dark:text-[var(--tx-sec)]">
                Tool
              </th>
              {FEATURES.map((f) => (
                <th
                  key={f.key}
                  className="whitespace-nowrap px-3 py-3 text-center text-xs font-medium uppercase tracking-wider text-[var(--tx-sec)] dark:text-[var(--tx-sec)]"
                >
                  {f.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {TOOLS.map((tool) => (
              <tr
                key={tool.name}
                className={[
                  "border-b border-[var(--dd-border-strong)] last:border-0 border-[var(--dd-border-strong)]",
                  tool.slug ? "" : "website-matrix-row--highlight",
                ].join(" ")}
              >
                <th
                  scope="row"
                  className="website-matrix-sticky whitespace-nowrap px-4 py-3 text-left font-normal"
                >
                  {tool.slug ? (
                    <Link
                      href={`/compare/${tool.slug}`}
                      className="group inline-flex items-center gap-1.5 font-medium text-[var(--dd-text)] transition-colors hover:text-[var(--dd-text)] dark:text-[var(--tx-sec)] dark:hover:text-[var(--tx-sec)]"
                    >
                      {tool.name}
                      <span className="sr-only"> vs Drydock</span>
                      <ArrowUpRight className="h-3.5 w-3.5 text-[var(--tx-sec)] transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5" />
                    </Link>
                  ) : (
                    <span className="website-matrix-name font-semibold">{tool.name}</span>
                  )}
                </th>
                {FEATURES.map((f) => (
                  <td key={f.key} className="px-3 py-3 text-center">
                    <ComparisonCellIcon value={tool.cells[f.key]} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-[var(--dd-border-strong)] px-4 py-3 text-xs text-[var(--tx-sec)] dark:text-[var(--tx-sec)]">
        <span className="inline-flex items-center gap-1.5">
          <ComparisonCellChip value="yes" /> Yes
        </span>
        <span className="inline-flex items-center gap-1.5">
          <ComparisonCellChip value="partial" /> Partial
        </span>
        <span className="inline-flex items-center gap-1.5">
          <ComparisonCellChip value="no" /> No
        </span>
        <span className="text-[var(--tx-sec)] dark:text-[var(--tx-sec)]">
          · Click a tool for the full breakdown
        </span>
      </div>

      <dl className="space-y-1 border-t border-[var(--dd-border-strong)] px-4 py-3 text-xs text-[var(--tx-sec)]">
        {DEFINITIONS.map(([term, meaning]) => (
          <div key={term}>
            <dt className="inline font-semibold">{term}: </dt>
            <dd className="inline">{meaning}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
