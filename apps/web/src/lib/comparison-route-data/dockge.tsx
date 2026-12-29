import { Bell, Eye, Network, Radio, RotateCcw, Shield } from "lucide-react";
import type { ComparisonRouteRawConfig } from "@/lib/comparison-route-data/types";
import { STABLE_CAPABILITIES } from "../site-config";

export const dockgeComparisonRouteData = {
  slug: "dockge",
  comparisonTable: `
Project status|Stable releases stalled since March 2025 (master still active)|Actively maintained|self
Language|TypeScript|TypeScript|tie
Web UI|Yes|Yes|tie
Primary focus|Compose stack management|Container update monitoring|tie
Image update detection|No|Yes, across ${STABLE_CAPABILITIES.registries} registries|self
Auto-update containers|No|Yes (optional, monitor-first)|self
Trigger integrations|No|${STABLE_CAPABILITIES.triggers} native trigger integrations|self
Security scanning|No|Trivy + SBOM + cosign verification|self
Rollback|No|Yes, on health check failure|self
Image backup|No|Pre-update backup with retention|self
Prometheus metrics|No|Full /metrics endpoint + Grafana template|self
OIDC authentication|No|Authelia, Auth0, Authentik|self
Distributed agents|Partial: each host runs a full Dockge instance|SSE-based lightweight agent architecture|self
Audit log|No|Yes, with REST API|self
Compose file editing|Yes (visual editor)|No (compose updates only)|competitor
Docker run → compose|Yes|No|competitor
Multi-language (i18n)|Yes (32 language files)|Yes (17 languages)|competitor
Container start/stop/restart|Yes|Yes|tie
Container grouping / stacks|Yes|Yes (auto-detected)|tie
Dark/light theme|Yes|Yes|tie
License|MIT|MIT|tie
`,
  highlightsTable: `
eye|Image Update Detection|Dockge manages compose stacks but doesn't check for image updates. Drydock continuously monitors ${STABLE_CAPABILITIES.registries} registries and notifies you when new versions are available.
shield|Security Scanning|Trivy vulnerability scanning, SBOM generation, and cosign signature verification before any update is applied. Dockge has no security scanning.
rotate|Safe Update Pipeline|Dry-run preview, pre-update backup, automatic rollback on health check failure, and maintenance windows. Dockge lets you manually update stacks but has no safety controls.
bell|${STABLE_CAPABILITIES.triggers} Trigger Integrations|Get notified about available updates via Slack, Discord, Telegram, Teams, Matrix, SMTP, MQTT, and more. Dockge has no notification system.
network|Distributed Monitoring|Drydock's lightweight agents connect to remote hosts without requiring a full web service on each machine. Dockge manages remote hosts by running a full Dockge instance on each one.
radio|${STABLE_CAPABILITIES.registries} Registry Integrations|Dedicated integrations for Docker Hub, GHCR, ECR, GCR, GAR, GitLab, Quay, Harbor, Artifactory, Nexus, and more. Dockge doesn't query registries at all.
`,
  highlightIconMap: {
    eye: Eye,
    shield: Shield,
    rotate: RotateCcw,
    bell: Bell,
    network: Network,
    radio: Radio,
  },
  metadataTitle: "Dockge Alternative: Drydock vs Dockge",
  metadataDescription:
    "Dockge manages compose stacks. Drydock watches registries and updates images. See how they differ and where they fit together.",
  metadataKeywords: [
    "dockge vs drydock",
    "dockge alternative",
    "dockge docker",
    "docker compose manager",
    "container update monitoring",
    "dockge replacement",
    "dockge container updates",
  ],
  openGraphDescription:
    "Compare Dockge and Drydock for Docker container management. See how compose management and update monitoring compare.",
  twitterDescription:
    "Compare Dockge and Drydock for Docker container management. See how compose management and update monitoring compare.",
  checked: {
    label: "Dockge 1.5.0",
    href: "https://github.com/louislam/dockge/tree/1.5.0",
  },
  competitorName: "Dockge",
  heroTitle: "Dockge vs Drydock",
  heroDescription: (
    <p>
      Dockge is a popular compose stack manager. Drydock focuses on{" "}
      <strong className="text-neutral-900 dark:text-neutral-200">
        container update monitoring and safe auto-updates
      </strong>
      . They solve different problems and can work well side-by-side: Dockge for managing compose
      files, Drydock for tracking and applying image updates.
    </p>
  ),
  migrationTitle: "Using Dockge?",
  migrationDescription:
    "Drydock and Dockge complement each other well. Use Dockge to manage your compose files and Drydock to monitor for image updates and apply them safely. One Docker command to add Drydock to your stack.",
  jsonLdName: "Dockge vs Drydock: Docker Compose & Container Update Comparison",
} satisfies ComparisonRouteRawConfig;
