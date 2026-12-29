import { Bell, Eye, Radio, RotateCcw, Shield } from "lucide-react";
import type { ComparisonRouteRawConfig } from "@/lib/comparison-route-data/types";
import { ROLE_DESCRIPTION, STABLE_CAPABILITIES } from "../site-config";

export const dozzleComparisonRouteData = {
  slug: "dozzle",
  comparisonTable: `
Project status|Actively maintained|Actively maintained|tie
Language|Go|TypeScript|tie
Web UI|Yes|Yes|tie
Primary focus|Real-time log viewing|Container update monitoring|tie
Image update detection|Yes, digest checks (v11)|Yes, across ${STABLE_CAPABILITIES.registries} registries|tie
Auto-update containers|Yes, bulk and scheduled (daily or weekly), with actions enabled|Yes (optional, monitor-first)|tie
Security scanning|No|Trivy + SBOM + cosign verification|self
Rollback|Yes, if the new container fails to start, restarts or turns unhealthy|Yes, on health check failure|tie
Image backup|Old container removed once the new one is stable, replaced image kept as one spare|Pre-update backup with retention|self
Trigger integrations|Slack, Discord, Ntfy, webhooks|${STABLE_CAPABILITIES.triggers} native trigger integrations|self
MQTT / Home Assistant|No|Yes|self
Prometheus metrics|No|Full /metrics endpoint + Grafana template|self
Audit log|No|Yes, with REST API|self
Log viewer|Advanced (SQL, split-screen, regex)|Live stream with regex search and download|competitor
Log analytics / SQL|Yes|No|competitor
Resource monitoring|Yes (CPU, memory and network, live)|Yes (CPU, memory, network)|tie
Multi-host agents|Yes, dedicated agent over TLS|Yes (SSE-based)|tie
Container start/stop/restart|Yes|Yes|tie
OIDC authentication|Yes, native GitHub and OIDC sign-in, or a forward proxy|Yes (Authelia, Auth0, Authentik)|tie
RBAC|Yes|${ROLE_DESCRIPTION}|${STABLE_CAPABILITIES.roles ? "tie" : "competitor"}
Docker Swarm|Yes|Planned|competitor
Kubernetes|Yes (since v8.11)|Planned (v2.0.0)|competitor
License|MIT|MIT|tie
`,
  highlightsTable: `
eye|Image Update Detection|Dozzle v11 added digest update checks. Drydock checks ${STABLE_CAPABILITIES.registries} registries and tells you whether a new version is a major, minor, patch or digest change before anything updates.
shield|Security Scanning|Trivy vulnerability scanning, SBOM generation, and cosign signature verification before updates are applied. Dozzle has no image security capabilities: no vulnerability scanning, SBOM generation, or signature verification.
rotate|Safe Update Pipeline|Dozzle v11 has bulk and scheduled auto-update with safe swap, cleanup, and automatic rollback when the new container fails to start or turns unhealthy. Drydock adds dry-run preview, a retained pre-update image backup, and maintenance windows.
bell|${STABLE_CAPABILITIES.triggers} Trigger Integrations|Drydock notifies across ${STABLE_CAPABILITIES.notifications} native channels including Slack, Discord, Telegram, Teams, Matrix, SMTP and MQTT. Its ${STABLE_CAPABILITIES.actions} actions run updates and commands. Dozzle sends runtime alerts (log patterns, CPU/memory spikes, container crashes) via webhooks to Slack, Discord, or ntfy.
radio|${STABLE_CAPABILITIES.registries} Registry Integrations|Dedicated integrations for Docker Hub, GHCR, ECR, GCR, GAR, GitLab, Quay, Harbor, Artifactory, Nexus, and more.
rotate|Works Great Together|Dozzle for deep log analysis and Drydock for update monitoring: Dozzle is a log viewer first and Drydock is built around updates, so they can run side-by-side in your Docker stack.
`,
  highlightIconMap: {
    eye: Eye,
    shield: Shield,
    rotate: RotateCcw,
    bell: Bell,
    radio: Radio,
  },
  metadataTitle: "Dozzle vs Drydock: Container Update Comparison",
  metadataDescription:
    "Dozzle is a real-time log viewer. Drydock monitors container updates. See how they complement each other.",
  metadataKeywords: [
    "dozzle vs drydock",
    "dozzle alternative",
    "dozzle docker",
    "docker log viewer",
    "container update monitoring",
    "dozzle replacement",
    "dozzle container updates",
  ],
  openGraphDescription:
    "Compare Dozzle and Drydock for Docker container management. See how log viewing and update monitoring compare.",
  twitterDescription: "Compare Dozzle and Drydock for Docker container management.",
  checked: {
    label: "Dozzle v11.6.7",
    href: "https://github.com/amir20/dozzle/tree/v11.6.7",
  },
  competitorName: "Dozzle",
  heroTitle: "Dozzle vs Drydock",
  heroDescription: (
    <p>
      Dozzle is a best-in-class real-time log viewer that added update checks and auto-update in
      v11. Drydock is built around{" "}
      <strong className="text-neutral-900 dark:text-neutral-200">
        container update monitoring and safe auto-updates
      </strong>
      . They overlap a little and work well together: Dozzle for log analysis, Drydock for keeping
      containers up-to-date.
    </p>
  ),
  migrationTitle: "Using Dozzle?",
  migrationDescription: `Drydock and Dozzle are complementary tools. Use Dozzle for real-time log viewing and Drydock for monitoring container updates and applying them safely. Drydock has ${STABLE_CAPABILITIES.notifications} notification channels, ${STABLE_CAPABILITIES.ciTriggers} CI triggers and ${STABLE_CAPABILITIES.actions} update actions. One Docker command to add Drydock.`,
  jsonLdName: "Dozzle vs Drydock: Container Log Viewer & Update Monitoring Comparison",
} satisfies ComparisonRouteRawConfig;
