import { Bell, Eye, Lock, Radio, RotateCcw, Shield } from "lucide-react";
import type { ComparisonRouteRawConfig } from "@/lib/comparison-route-data/types";
import { STABLE_CAPABILITIES } from "../site-config";

export const komodoComparisonRouteData = {
  slug: "komodo",
  comparisonTable: `
Project status|Actively maintained|Actively maintained|tie
Language|Rust + TypeScript|TypeScript|tie
Web UI|Yes|Yes|tie
Image update detection|Yes|Yes|tie
Auto-update containers|Yes|Yes (monitor-first)|tie
Distributed agents|Yes, Periphery agents|Yes, SSE-based agents|tie
Rollback|No|Yes, on health check failure|self
Maintenance windows|Scheduled Procedures set update timing. Its maintenance windows mute alerts|Yes, windows limit when auto-updates run|tie
Lifecycle hooks (pre/post)|Yes, pre and post deploy on Stacks|Yes, with timeout & abort|tie
Image backup|No|Pre-update backup with retention|self
Security scanning (Trivy)|No|Trivy + SBOM + cosign verification|self
Registry providers|Any Docker-compatible registry, with accounts|${STABLE_CAPABILITIES.registries} dedicated integrations|self
Trigger integrations|Slack, Discord, Ntfy, Pushover, custom HTTP endpoint|${STABLE_CAPABILITIES.triggers} native trigger integrations|self
MQTT / Home Assistant|No|Yes|self
OIDC / SSO|Yes|Yes (Authelia, Auth0, Authentik)|tie
Passkey / TOTP 2FA|Yes|TOTP; passkeys planned|competitor
CI/CD pipelines|Yes|No (webhook API for CI/CD)|competitor
TypeScript scripting|Yes (Actions)|Planned|competitor
TOML GitOps config|Yes|Planned (YAML)|competitor
CLI tool|Yes|Yes (scan, config, totp)|tie
Prometheus metrics|No|Full /metrics endpoint + Grafana template|self
Audit log|Yes|Yes, with REST API|tie
License|GPL-3.0|MIT|tie
`,
  highlightsTable: `
rotate|Update Safety Controls|Drydock adds automatic rollback on health check failure, and maintenance windows that limit when auto-updates run. Komodo's maintenance windows mute alerts, and its update timing is a scheduled Procedure.
shield|Security Scanning|Trivy vulnerability scanning, SBOM generation (CycloneDX & SPDX), and cosign image signature verification, built in. Komodo has no integrated security scanning.
eye|Prometheus Metrics|A /metrics endpoint and an importable Grafana dashboard template. We found no Prometheus endpoint in Komodo.
radio|${STABLE_CAPABILITIES.registries} Registry Providers|Dedicated integrations for Docker Hub, GHCR, ECR, GCR, GAR, GitLab, Quay, Harbor, Artifactory, Nexus, and more. Komodo works with any Docker-compatible registry through accounts.
bell|${STABLE_CAPABILITIES.triggers} Trigger Integrations|Slack, Discord, Telegram, Teams, Matrix, SMTP, MQTT, Kafka, Gotify, NTFY, and more. Komodo includes built-in alerters for Slack, Discord, Ntfy, and Pushover; anything beyond those requires a self-hosted custom alerter integration.
lock|Fully Open Source|Every Drydock feature is free and open source. Drydock is MIT licensed and Komodo is GPL-3.0 licensed.
`,
  highlightIconMap: {
    rotate: RotateCcw,
    shield: Shield,
    eye: Eye,
    radio: Radio,
    bell: Bell,
    lock: Lock,
  },
  metadataTitle: "Komodo vs Drydock: Container Update Comparison",
  metadataDescription:
    "Komodo is a broader DevOps platform. Drydock adds automatic rollback, vulnerability scanning and MQTT for Home Assistant.",
  metadataKeywords: [
    "komodo vs drydock",
    "komodo alternative",
    "komodo docker",
    "container update monitoring",
    "docker container updater",
    "komodo replacement",
    "komo.do alternative",
  ],
  openGraphDescription:
    "Compare Komodo and Drydock for container management and update monitoring. See how their feature sets differ.",
  twitterDescription: "Compare Komodo and Drydock for container management and update monitoring.",
  checked: {
    label: "Komodo v2.4.0",
    href: "https://github.com/moghtech/komodo/tree/v2.4.0",
  },
  competitorName: "Komodo",
  heroTitle: "Komodo vs Drydock",
  heroDescription: (
    <p>
      Komodo is a broad DevOps platform with CI/CD, GitOps, and container management. Drydock
      focuses specifically on{" "}
      <strong className="text-neutral-900 dark:text-neutral-200">
        safe container update monitoring
      </strong>{" "}
      with rollback, maintenance windows, security scanning, and {STABLE_CAPABILITIES.registries}{" "}
      registry integrations, plus {STABLE_CAPABILITIES.notifications} notification services and{" "}
      {STABLE_CAPABILITIES.actions} update actions.
    </p>
  ),
  migrationTitle: "Considering Komodo?",
  migrationDescription:
    "Komodo and Drydock serve different needs. If you want safe, monitored container updates with rollback and security scanning, Drydock is purpose-built for that. One Docker command to get started.",
  jsonLdName: "Komodo vs Drydock: Container Update Monitoring Comparison",
} satisfies ComparisonRouteRawConfig;
