import { Bell, Eye, Lock, Radio, RotateCcw, Shield } from "lucide-react";
import type { ComparisonRouteRawConfig } from "@/lib/comparison-route-data/types";
import { ROLE_DESCRIPTION, STABLE_CAPABILITIES } from "../site-config";

export const portainerComparisonRouteData = {
  slug: "portainer",
  comparisonTable: `
Project status|Actively maintained|Actively maintained|tie
Pricing|Free CE / Paid BE ($$$)|Free, MIT licensed|self
Web UI|Yes|Yes|tie
Image update detection|Partial: Business Edition only, compares digests|Yes|self
Auto-update containers|Partial: redeploys Git stacks on a new commit. Re-pull and webhooks are Business only|Yes (monitor-first)|self
Rollback|Partial: manual for Swarm and Kubernetes. Nothing automatic for standalone containers|Yes, on health check failure|self
Maintenance windows|Partial: change windows for GitOps updates, Business Edition only|Yes|self
Lifecycle hooks (pre/post)|No|Yes, with timeout & abort|self
Image backup & dry-run|No|Pre-update backup + dry-run preview|self
Security scanning|Partial: Kubernetes only, a Trivy Operator policy in STS 3.x|Trivy or Grype + SBOM + cosign (free)|self
Distributed agents|Yes, Agent and Edge Agent|Yes, SSE-based agents|tie
Registry providers|Major registries|${STABLE_CAPABILITIES.registries} dedicated integrations|self
Trigger integrations|Slack, Teams, email, webhook (Business Edition only)|${STABLE_CAPABILITIES.triggers} native trigger integrations|self
MQTT / Home Assistant|No|Yes|self
Grafana dashboard|No|Yes, importable template|self
OIDC / SSO|Yes|Yes (Authelia, Auth0, Authentik)|tie
RBAC|Yes (BE only)|${ROLE_DESCRIPTION}|${STABLE_CAPABILITIES.roles ? "self" : "competitor"}
Kubernetes support|Yes|Planned (v2.0.0)|competitor
Docker Swarm|Yes|Planned (v2.0.0)|competitor
Web terminal / shell|Yes|Planned|competitor
Compose templates|Yes|Planned|competitor
Audit log|Yes (BE only)|Yes (free)|self
License|Zlib (CE) / Proprietary (BE)|MIT|tie
`,
  highlightsTable: `
rotate|Update Safety Controls|Automatic rollback on a failed health check, maintenance windows, lifecycle hooks, and dry-run preview. Portainer has no automatic rollback for standalone containers, and its change windows need Business Edition.
shield|Free Security Scanning|Drydock scans with Trivy or Grype in separate worker containers, so its image bundles no scanner. SBOM generation and cosign verification are free too. Portainer's vulnerability scanning policy is for Kubernetes, in its STS 3.x line.
lock|No Paywall|Every Drydock feature is free and open source. Portainer gates audit logs, RBAC, and notification integrations behind the paid Business Edition.
bell|${STABLE_CAPABILITIES.triggers} Trigger Integrations|Slack, Discord, Telegram, Teams, Matrix, SMTP, MQTT, Kafka, Gotify, NTFY, and more, all free. Portainer CE has no alerting integrations. Slack, Teams, email and webhook notifications need the paid Business Edition.
radio|${STABLE_CAPABILITIES.registries} Registry Integrations|Dedicated integrations for Docker Hub, GHCR, ECR, GCR, GAR, GitLab, Quay, Harbor, Artifactory, Nexus, and more with per-registry configuration.
eye|Focused on Updates|Drydock does one job: container updates. Portainer is a full management platform.
`,
  highlightIconMap: {
    rotate: RotateCcw,
    shield: Shield,
    lock: Lock,
    bell: Bell,
    radio: Radio,
    eye: Eye,
  },
  metadataTitle: "Portainer vs Drydock: Container Update Comparison",
  metadataDescription: `Portainer manages whole stacks. Drydock focuses on update monitoring with rollback, security scanning and ${STABLE_CAPABILITIES.registries} registries.`,
  metadataKeywords: [
    "portainer vs drydock",
    "portainer alternative",
    "portainer replacement",
    "portainer free alternative",
    "container update monitoring",
    "portainer open source alternative",
    "portainer docker alternative",
  ],
  openGraphDescription:
    "Compare Portainer and Drydock for container update monitoring. See how focused update monitoring compares to a full management platform.",
  twitterDescription: "Compare Portainer and Drydock for container update monitoring.",
  checked: {
    label: "Portainer 2.45.6 LTS",
    href: "https://github.com/portainer/portainer/tree/2.45.6",
  },
  competitorName: "Portainer",
  heroTitle: "Portainer vs Drydock",
  heroDescription: (
    <p>
      Portainer is a full container management platform with a broad feature set. Drydock is a{" "}
      <strong className="text-neutral-900 dark:text-neutral-200">focused update monitor</strong>{" "}
      with automatic rollback, maintenance windows, lifecycle hooks, and free vulnerability scanning
      for Docker containers.
    </p>
  ),
  migrationTitle: "Using Portainer?",
  migrationDescription:
    "Drydock can run alongside Portainer. Use Portainer for general container management and Drydock for update monitoring with safety controls, security scanning, and broad notification support, all without a paid tier.",
  jsonLdName: "Portainer vs Drydock: Container Update Monitoring Comparison",
} satisfies ComparisonRouteRawConfig;
