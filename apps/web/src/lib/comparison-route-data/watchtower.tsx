import { Archive, Check, Eye, Monitor, Network, Radio, RotateCcw, Shield } from "lucide-react";
import type { ComparisonRouteRawConfig } from "@/lib/comparison-route-data/types";
import { STABLE_CAPABILITIES } from "../site-config";

export const watchtowerComparisonRouteData = {
  slug: "watchtower",
  comparisonTable: `
Project status|Archived Dec 2025; last release v1.7.1 (Nov 2023). Unofficial community fork still released|Actively maintained|self
Language|Go|TypeScript|tie
Web UI|None (CLI only)|Full dashboard|self
Auto-update|Yes, pulls and restarts by default|Yes (optional, monitor-first)|tie
Monitor-only mode|Yes, but it still pulls new images|Yes, checks don't pull images|tie
Dry-run preview|No|Yes|self
Registry support|Docker Hub + private via Docker config|${STABLE_CAPABILITIES.registries} dedicated registry integrations|self
Trigger integrations|Via Shoutrrr (~20 services)|${STABLE_CAPABILITIES.triggers} native trigger integrations|tie
Security scanning|None|Trivy + SBOM + cosign verification|self
Per-container scheduling|No|No, the schedule is per watcher|tie
Include/exclude patterns|Labels and container names|Labels, regex, image sets|tie
Distributed/remote hosts|Limited|SSE-based agent architecture|self
Prometheus metrics|Basic, with a Grafana dashboard|Full /metrics endpoint + Grafana template|tie
Audit log|No|Yes, with REST API|self
Rollback|No|Yes, on health check failure|self
Authentication|None|OIDC (Authelia, Auth0, Authentik)|self
Container actions|Restart only (via update)|Start/stop/restart from UI/API|self
Docker Compose updates|Limited|Full compose pull & recreate|self
Lifecycle hooks|Yes. Failing exit codes other than 75 don't stop the update|Yes (pre/post with abort & audit)|tie
Image backup|No|Pre-update backup with retention|self
Webhook API|HTTP API (token-authenticated, on-demand trigger)|Event-driven webhooks (token-authenticated)|tie
License|Apache 2.0|MIT|tie
`,
  highlightsTable: `
monitor|Full Web Dashboard|Watchtower is CLI-only with no built-in UI. Drydock ships with a full web dashboard for browsing containers, viewing update status, triggering actions, and inspecting logs, no terminal required.
eye|Monitor-First Design|Watchtower's default behavior auto-pulls and restarts containers without confirmation. Drydock is monitor-first by design: it detects updates and notifies you, with optional dry-run preview before any changes are applied.
shield|Security Scanning|Drydock integrates Trivy vulnerability scanning, SBOM generation (CycloneDX & SPDX), and cosign image signature verification. Watchtower has no security scanning capabilities.
network|Distributed Architecture|Monitor remote Docker hosts via lightweight SSE-based agents with a centralized dashboard. Watchtower is limited to the local Docker socket or basic remote connections.
radio|${STABLE_CAPABILITIES.registries} Registry Integrations|Dedicated integrations for Docker Hub, GHCR, ECR, GCR, GAR, GitLab, Quay, LSCR, ACR, Harbor, Artifactory, Nexus, and more, each with provider-specific auth handling rather than a shared Docker credential file.
rotate|Rollback & Backup|Pre-update image backups with configurable retention and automatic rollback on health check failure. Watchtower has no rollback or backup mechanism.
`,
  highlightIconMap: {
    monitor: Monitor,
    eye: Eye,
    shield: Shield,
    network: Network,
    radio: Radio,
    rotate: RotateCcw,
  },
  metadataTitle: "Watchtower Alternative: Drydock vs Watchtower",
  metadataDescription: `Watchtower was archived in December 2025. Drydock is maintained, with a web UI, ${STABLE_CAPABILITIES.registries} registries, vulnerability scanning and rollback.`,
  metadataKeywords: [
    "watchtower vs drydock",
    "watchtower alternative",
    "watchtower replacement",
    "watchtower archived",
    "container update monitoring",
    "docker container updater",
    "watchtower docker alternative",
    "containrrr watchtower",
  ],
  openGraphDescription:
    "Compare Watchtower and Drydock for container update monitoring. Watchtower was archived Dec 2025. See how Drydock provides a modern, actively maintained alternative.",
  twitterDescription:
    "Compare Watchtower and Drydock for container update monitoring. Watchtower was archived Dec 2025. See how Drydock provides a modern, actively maintained alternative.",
  checked: {
    label: "Watchtower v1.7.1",
    href: "https://github.com/containrrr/watchtower/tree/v1.7.1",
  },
  competitorName: "Watchtower",
  heroTitle: "Watchtower alternative: Drydock vs Watchtower",
  heroDescription: (
    <>
      <p>
        Watchtower was{" "}
        <strong className="text-neutral-900 dark:text-neutral-200">
          archived in December 2025
        </strong>
        . Its last release was v1.7.1 in November 2023, and an unofficial community fork,
        nicholas-fedor/watchtower, is still released. Drydock is an actively maintained,
        MIT-licensed alternative with a web dashboard, dry-run preview, image backup and automatic
        rollback on health-check failure, and it checks {STABLE_CAPABILITIES.registries} registries.
      </p>
      <p>
        Still running Watchtower? The{" "}
        <a href="/docs/guides/migrating-from-watchtower" className="underline">
          Migrating from Watchtower
        </a>{" "}
        guide has the label and variable tables, and <code>config migrate --source watchtower</code>{" "}
        converts the labels that have an equal. Drydock watches the same Docker socket, so label the
        containers you want tracked with <code>dd.watch=true</code>, add a{" "}
        <code>DD_NOTIFICATION_*</code> trigger for each service you used through Shoutrrr, and turn
        on a <code>DD_ACTION_*</code> trigger only for the containers you want updated
        automatically.
      </p>
    </>
  ),
  competitorBadge: {
    icon: Archive,
    label: "Watchtower: Archived",
    className:
      "bg-neutral-200 px-3 py-1 text-sm text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400",
  },
  selfBadge: {
    icon: Check,
    label: "Drydock: Actively Maintained",
    className:
      "bg-emerald-100 px-3 py-1 text-sm text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-400",
  },
  migrationTitle: "Coming from Watchtower?",
  migrationDescription:
    "Drydock takes a different approach than Watchtower: it's monitor-first rather than update-first. This means you get visibility into what's available before anything changes. Getting started takes one Docker command. The migration guide at /docs/guides/migrating-from-watchtower covers every Watchtower label and variable.",
  jsonLdName: "Watchtower Alternative: Drydock vs Watchtower",
} satisfies ComparisonRouteRawConfig;
