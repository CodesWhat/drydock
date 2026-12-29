import { Bell, Layers, Monitor, Radio, RotateCcw, Shield } from "lucide-react";
import type { ComparisonRouteRawConfig } from "@/lib/comparison-route-data/types";
import { STABLE_CAPABILITIES } from "../site-config";

export const diunComparisonRouteData = {
  slug: "diun",
  comparisonTable: `
Project status|Actively maintained|Actively maintained|tie
Language|Go|TypeScript|tie
Web UI|None (CLI / daemon)|Full dashboard|self
Auto-update containers|No (notify only)|Yes (optional)|self
Docker Compose updates|No|Yes, pull & recreate|self
Registry support|Any registry, with regopts credentials or Docker config.json|${STABLE_CAPABILITIES.registries} dedicated registry integrations|self
Trigger integrations|17 services|${STABLE_CAPABILITIES.triggers} native trigger integrations|self
Security scanning|None|Trivy + SBOM + cosign verification|self
OIDC authentication|None|Authelia, Auth0, Authentik|self
REST API|Partial (gRPC CLI)|Full REST API|self
Prometheus metrics|Yes (since v4.32.0)|Full /metrics endpoint + Grafana template|tie
MQTT / Home Assistant|Partial|Yes|self
Image backup & rollback|No|Pre-update backup with retention + auto rollback|self
Container grouping|No|Smart stack detection with batch actions|self
Lifecycle hooks|No|Pre/post-update shell commands|self
Webhook API|No|Token-authenticated webhooks for CI/CD|self
Container actions|No|Start/stop/restart from UI/API|self
Distributed agents|No (one instance per host)|SSE-based agent architecture|self
Kubernetes support|Yes|Planned (v2.0.0)|competitor
Semver-aware updates|Yes, opt-in watchMode for full semver versions|Yes|tie
Audit log|No|Yes, with REST API|self
License|MIT|MIT|tie
`,
  highlightsTable: `
monitor|Full Web Dashboard|Diun is a CLI daemon with no built-in UI. Drydock provides a full web dashboard for browsing containers, viewing update status, triggering actions, and inspecting logs, all from the browser.
layers|Auto-Update Containers|Diun is notification-only: it tells you about updates but can't apply them. Drydock can monitor and notify, but also optionally pull images and recreate containers via Docker Compose.
shield|Security Scanning|Drydock integrates Trivy vulnerability scanning, SBOM generation (CycloneDX & SPDX), and cosign signature verification. Diun has no security scanning capabilities.
radio|${STABLE_CAPABILITIES.registries} Registry Integrations|Drydock has dedicated integrations for Docker Hub, GHCR, ECR, GCR, GAR, GitLab, Quay, Harbor, Artifactory, Nexus, and more. Diun takes credentials from its regopts setting or Docker's config.json.
rotate|Rollback & Backup|Pre-update image backups with configurable retention and automatic rollback on health check failure. Diun can't update containers, so rollback isn't applicable.
bell|Audit Trail & Observability|Drydock ships a full audit log with REST API and a Prometheus /metrics endpoint with Grafana dashboard template. Diun added a basic /metrics endpoint in v4.32.0 but has no audit trail or Grafana integration.
`,
  highlightIconMap: {
    monitor: Monitor,
    layers: Layers,
    shield: Shield,
    radio: Radio,
    rotate: RotateCcw,
    bell: Bell,
  },
  metadataTitle: "Diun vs Drydock: Container Update Comparison",
  metadataDescription: `Diun only notifies. Drydock adds a web UI, auto-updates, vulnerability scanning and ${STABLE_CAPABILITIES.registries} registry integrations.`,
  metadataKeywords: [
    "diun vs drydock",
    "diun alternative",
    "docker image update notifier",
    "diun docker",
    "container update monitoring",
    "docker container updater",
    "diun replacement",
  ],
  openGraphDescription:
    "Compare Diun and Drydock for container update monitoring. See how Drydock adds a full web UI, auto-updates, security scanning, and more.",
  twitterDescription:
    "Compare Diun and Drydock for container update monitoring. See how Drydock adds a full web UI, auto-updates, security scanning, and more.",
  checked: {
    label: "Diun v4.34.0",
    href: "https://github.com/crazy-max/diun/tree/v4.34.0",
  },
  competitorName: "Diun",
  heroTitle: "Diun vs Drydock",
  heroDescription: (
    <p>
      Diun (Docker Image Update Notifier) is a lightweight notification tool. Drydock builds on the
      same monitoring concept but adds a{" "}
      <strong className="text-neutral-900 dark:text-neutral-200">
        full web UI, auto-updates, security scanning
      </strong>
      , and comprehensive container management capabilities.
    </p>
  ),
  migrationTitle: "Coming from Diun?",
  migrationDescription:
    "If you're using Diun for notifications, Drydock can do the same, plus give you a full dashboard, auto-updates, security scanning, and container management. One Docker command to get started.",
  jsonLdName: "Diun vs Drydock: Container Update Monitoring Comparison",
} satisfies ComparisonRouteRawConfig;
