import { Archive, Bell, Check, Eye, Monitor, Radio, RotateCcw, Shield } from "lucide-react";
import type { ComparisonRouteRawConfig } from "@/lib/comparison-route-data/types";
import { STABLE_CAPABILITIES } from "../site-config";

export const ouroborosComparisonRouteData = {
  slug: "ouroboros",
  comparisonTable: `
Project status|Unmaintained (since ~2020)|Actively maintained|self
Language|Python|TypeScript|tie
Web UI|None (CLI only)|Full dashboard|self
Auto-update containers|Yes|Yes (optional, monitor-first)|tie
Docker Compose updates|No|Yes, pull & recreate|self
Registry support|Docker Hub and private, via Docker config or REPO_USER/REPO_PASS|${STABLE_CAPABILITIES.registries} dedicated registry integrations|self
Trigger integrations|Apprise passthrough|${STABLE_CAPABILITIES.triggers} native trigger integrations|tie
Security scanning|None|Trivy + SBOM + cosign verification|self
OIDC authentication|None|Authelia, Auth0, Authentik|self
REST API|None|Full REST API|self
Prometheus metrics|Basic (container update counts; official Grafana template available)|Full /metrics endpoint + Grafana template|tie
Image backup & rollback|No|Pre-update backup with retention + auto rollback|self
Container grouping|No|Smart stack detection with batch actions|self
Lifecycle hooks|No|Pre/post-update shell commands|self
Webhook API|No|Token-authenticated webhooks for CI/CD|self
Container actions|No|Start/stop/restart from UI/API|self
Distributed agents|Partial: several Docker hosts through DOCKER_SOCKETS|SSE-based agent architecture|self
Audit log|No|Yes, with REST API|self
Semver-aware updates|No|Yes|self
Digest watching|Yes|Yes|tie
Multi-arch (amd64/arm64)|Yes|Yes|tie
License|MIT|MIT|tie
`,
  highlightsTable: `
monitor|Full Web Dashboard|Ouroboros is CLI-only with no built-in UI. Drydock ships with a full web dashboard for browsing containers, viewing update status, triggering actions, and inspecting logs.
eye|Monitor-First Design|Drydock is monitor-first by design: it detects updates and notifies you, with dry-run preview before any changes are applied. Ouroboros updates containers by default and has a --dry-run flag.
shield|Security Scanning|Drydock integrates Trivy vulnerability scanning, SBOM generation (CycloneDX & SPDX), and cosign image signature verification. Ouroboros has no security scanning.
radio|${STABLE_CAPABILITIES.registries} Registry Integrations|Dedicated integrations for Docker Hub, GHCR, ECR, GCR, GAR, GitLab, Quay, Harbor, Artifactory, Nexus, and more. Ouroboros takes credentials from Docker config or REPO_USER and REPO_PASS.
rotate|Rollback & Backup|Pre-update image backups with configurable retention and automatic rollback on health check failure. Ouroboros has no rollback or backup mechanism.
bell|${STABLE_CAPABILITIES.triggers} Trigger Integrations|Drydock notifies across ${STABLE_CAPABILITIES.notifications} native channels including Slack, Discord, Telegram, Teams, Matrix, SMTP and MQTT. Its ${STABLE_CAPABILITIES.actions} actions run updates and commands. Ouroboros sends notifications through Apprise and runs on an interval or cron schedule.
`,
  highlightIconMap: {
    monitor: Monitor,
    eye: Eye,
    shield: Shield,
    radio: Radio,
    rotate: RotateCcw,
    bell: Bell,
  },
  metadataTitle: "Ouroboros Alternative: Drydock vs Ouroboros",
  metadataDescription:
    "Ouroboros is no longer maintained. Drydock is an active alternative with a web UI, vulnerability scanning and rollback.",
  metadataKeywords: [
    "ouroboros vs drydock",
    "ouroboros alternative",
    "ouroboros replacement",
    "ouroboros docker",
    "container update monitoring",
    "docker container updater",
    "pyouroboros",
  ],
  openGraphDescription:
    "Compare Ouroboros and Drydock for container update monitoring. Ouroboros is no longer maintained. See how Drydock provides a modern alternative.",
  twitterDescription:
    "Compare Ouroboros and Drydock for container update monitoring. Ouroboros is no longer maintained. See how Drydock provides a modern alternative.",
  checked: {
    label: "Ouroboros 1.4.3",
    href: "https://github.com/pyouroboros/ouroboros/tree/1.4.3",
  },
  competitorName: "Ouroboros",
  heroTitle: "Ouroboros vs Drydock",
  heroDescription: (
    <p>
      The original pyouroboros project has been{" "}
      <strong className="text-neutral-900 dark:text-neutral-200">
        unmaintained since around 2020
      </strong>{" "}
      (last release: v1.4.3, December 2019). Drydock offers a modern, actively maintained
      alternative with a full web UI, security scanning, and comprehensive container management.
    </p>
  ),
  competitorBadge: {
    icon: Archive,
    label: "Ouroboros: Unmaintained",
    className:
      "bg-neutral-200 px-3 py-1 text-sm text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400",
  },
  selfBadge: {
    icon: Check,
    label: "Drydock: Actively Maintained",
    className:
      "bg-emerald-100 px-3 py-1 text-sm text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-400",
  },
  migrationTitle: "Coming from Ouroboros?",
  migrationDescription:
    "Ouroboros hasn't been updated in years. Drydock gives you the same auto-update capability plus a full dashboard, security scanning, rollback, and much more. One Docker command to get started.",
  jsonLdName: "Ouroboros vs Drydock: Container Update Monitoring Comparison",
} satisfies ComparisonRouteRawConfig;
