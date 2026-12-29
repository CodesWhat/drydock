import { Bell, History, Lock, Network, Radio, RotateCcw } from "lucide-react";
import type { ComparisonRouteRawConfig } from "@/lib/comparison-route-data/types";
import { STABLE_CAPABILITIES } from "../site-config";

export const dockhandComparisonRouteData = {
  slug: "dockhand",
  comparisonTable: `
Project status|Actively maintained|Actively maintained|tie
Language|Svelte + TypeScript (Node.js)|TypeScript|tie
Web UI|Yes|Yes|tie
Image update detection|Yes|Yes|tie
Semver-aware updates|Partial: reports newer tags, advisory only|Yes, can update to the newer tag|self
Auto-update containers|Yes|Yes (monitor-first)|tie
Vulnerability scanning|Yes (Safe-Pull Protection)|Yes (Trivy + SBOM + cosign)|tie
Block vulnerable updates|Yes, for auto-updates|Yes, Update Bouncer|tie
Rollback|Partial: restores the old container when a recreate fails|Yes, also on a failed health check|self
Maintenance windows|No|Yes|self
Lifecycle hooks (pre/post)|No|Yes, with timeout & abort|self
Image backup|No|Pre-update backup with retention|self
Registry providers|Major registries|${STABLE_CAPABILITIES.registries} dedicated integrations|self
Trigger integrations|SMTP, Gotify, ntfy, Pushover, Telegram, Discord, Slack, Teams, MQTT, webhooks and more, plus apprise-api|${STABLE_CAPABILITIES.triggers} native trigger integrations|tie
MQTT / Home Assistant|Yes|Yes|tie
Distributed agents|Yes (headless agents)|Yes (SSE-based agents)|tie
OIDC / SSO|Yes|Yes (Authelia, Auth0, Authentik)|tie
Prometheus metrics|Yes|Full /metrics endpoint + Grafana template|tie
Audit log|Activity log (free); compliance audit log (Enterprise only)|Yes, free (REST API)|self
Git-based stack deployment|Yes|Planned|competitor
Web terminal / shell|Yes|Planned|competitor
File browser|Yes|Planned|competitor
Secret management|Yes, many secret providers|Planned (free)|competitor
License|BSL 1.1: each version becomes Apache 2.0 after four years. Business production use needs a paid license|MIT|self
`,
  highlightsTable: `
rotate|Update Safety Controls|Automatic rollback on a failed health check, maintenance windows, and lifecycle hooks. Dockhand restores the old container when a recreate fails. We found no health check gate, maintenance windows or lifecycle hooks in it.
radio|${STABLE_CAPABILITIES.registries} Registry Providers|Dedicated integrations for Docker Hub, GHCR, ECR, GCR, GAR, GitLab, Quay, Harbor, Artifactory, Nexus, and more. That is broader registry support than Dockhand.
bell|${STABLE_CAPABILITIES.triggers} Trigger Integrations|Slack, Discord, Telegram, Teams, Matrix, SMTP, MQTT, Kafka, Gotify, NTFY, and more. Dockhand also sends to Discord, Slack, MQTT, webhooks and a self-hosted apprise-api. Drydock's ${STABLE_CAPABILITIES.triggers} native integrations include Kafka, Matrix and MQTT for Home Assistant.
history|Free Audit Log|Full audit trail with REST API and Prometheus counter, included free. Dockhand includes a basic activity log in the free tier, but compliance-grade audit logging requires the Enterprise edition.
network|SSE-Based Agents|Both tools support distributed monitoring. Drydock uses SSE-based agents for real-time communication with a centralized dashboard.
lock|Fully Open Source|Every Drydock feature is free and open source. Dockhand keeps compliance audit logging for Enterprise, and business production use needs a paid license.
`,
  highlightIconMap: {
    rotate: RotateCcw,
    radio: Radio,
    bell: Bell,
    history: History,
    network: Network,
    lock: Lock,
  },
  metadataTitle: "Dockhand vs Drydock: Container Update Comparison",
  metadataDescription: `Dockhand and Drydock side by side: ${STABLE_CAPABILITIES.registries} registries, health check rollback, distributed agents and update actions.`,
  metadataKeywords: [
    "dockhand vs drydock",
    "dockhand alternative",
    "dockhand docker",
    "container update monitoring",
    "docker container updater",
    "dockhand replacement",
  ],
  openGraphDescription:
    "Compare Dockhand and Drydock for container update monitoring. Both offer update detection with web UIs. See how their feature sets differ.",
  twitterDescription: "Compare Dockhand and Drydock for container update monitoring.",
  checked: {
    label: "Dockhand v1.0.62",
    href: "https://github.com/Finsys/dockhand/tree/v1.0.62",
  },
  competitorName: "Dockhand",
  heroTitle: "Dockhand vs Drydock",
  heroDescription: (
    <p>
      Dockhand and Drydock are both container update tools with web UIs and security scanning.
      Drydock adds{" "}
      <strong className="text-neutral-900 dark:text-neutral-200">
        rollback on a failed health check, maintenance windows, lifecycle hooks
      </strong>
      , image backups, and dedicated registry integrations, all free and open source.
    </p>
  ),
  migrationTitle: "Considering Dockhand?",
  migrationDescription:
    "Both are solid choices. If you want update safety controls (health check rollback, maintenance windows, hooks) and native registry and notification integrations, all free, Drydock is built for that. One Docker command to get started.",
  jsonLdName: "Dockhand vs Drydock: Container Update Monitoring Comparison",
} satisfies ComparisonRouteRawConfig;
