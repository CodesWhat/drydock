import { Bell, CalendarClock, ListChecks, Radio, RotateCcw, Shield } from "lucide-react";
import type { ComparisonRouteRawConfig } from "@/lib/comparison-route-data/types";
import { ROLE_DESCRIPTION, STABLE_CAPABILITIES } from "../site-config";

export const arcaneComparisonRouteData = {
  slug: "arcane",
  comparisonTable: `
Project status|Actively maintained (40 stable releases since June 29, 2026)|Actively maintained|tie
Language / stack|Go backend, SvelteKit frontend|TypeScript (full ESM)|tie
License|BSD-3-Clause|MIT|tie
Web UI|Yes|Yes|tie
Auto-update|Yes|Yes (optional, monitor-first)|tie
Semver-aware updates|Yes (opt-in)|Yes|tie
General container management (create, exec, commit)|Yes, full container CRUD plus shell exec and commit-to-image|No, update-focused (start/stop/restart/redeploy only)|competitor
Compose project management|Yes, create/deploy/redeploy/destroy with an in-app editor|No, updates existing stacks only|competitor
Git-based stack deployment|Yes, Git-synced projects with auto sync and webhook redeploy|No, planned|competitor
Podman support|Yes, via the Docker-compatible socket|Yes, via the Docker-compatible socket|tie
Image management (browse, pull, tag, prune)|Yes, dedicated Images page with registry search, pull, tag, and dangling/all-unused prune|Browse and prune, with scheduled cleanup. No pull or tag|competitor
Docker Swarm cluster management|Yes, nodes, services, stacks, configs, and secrets|No|competitor
Native mobile apps|Yes, iOS and Android with push notifications (beta)|No|competitor
Multi-host architecture|Yes, Direct or Edge Agent (gRPC or WebSocket)|Yes, SSE-based agents|tie
Vulnerability scanning|Yes, scheduled Trivy scans|Yes, Trivy + Grype scans|tie
SBOM for scanned images|No, SBOM covers only Arcane's own release artifacts|Yes, SPDX and CycloneDX for every scanned image|self
Image signature verification|No|Yes, cosign verification|self
Block vulnerable updates|Yes, over severity limits you set (off by default)|Yes, Update Bouncer|tie
Auto-patch vulnerable OS packages|Yes, in-place patching via Copacetic|No|competitor
Rollback|Partial: restores the old container if the new one fails to create or start, and rolls back Swarm services|Yes, also on a failed health check|self
Maintenance windows|No|Yes|self
Pre/post update lifecycle hooks|No, only a pre-deploy hook for Git-synced projects|Yes, dd.hook.pre and dd.hook.post|self
Update review workflow|Updates page: apply now or ignore, per item|Dedicated Approval Queue: approve, reject, or defer with a full audit trail|self
Notification threshold filtering|No level threshold found (semver tag updates are opt-in)|Yes, all/major/minor/patch/digest across ${STABLE_CAPABILITIES.triggers} triggers|self
Registry providers|Generic credential matching plus first-class ECR|${STABLE_CAPABILITIES.registries} named providers with per-provider auth|self
RBAC / roles|Yes, built-in and custom roles with OIDC group mapping|${ROLE_DESCRIPTION}|competitor
Scoped API keys|Yes, per-resource:action permission catalog|Yes, coarse scopes (read, containers:watch, containers:control, containers:update, triggers:test, api-keys:manage, admin)|tie
`,
  highlightsTable: `
rotate|Rollback on a Failed Health Check|Drydock watches the container's HEALTHCHECK after an update and can automatically stop, remove, and recreate it from an immutable digest-pinned backup. Arcane restores the old container when the new one fails to create or start. We found no health check gate.
calendar-clock|Maintenance Windows and Update Hooks|Schedule when auto-updates are allowed to run, and fire a shell command before or after every update with dd.hook.pre and dd.hook.post. Arcane has a pre-deploy hook for Git-synced projects, and we found no maintenance windows.
shield|SBOM and Signature Checks|Trivy or Grype scanning, an SBOM (SPDX and CycloneDX) for every scanned image and cosign signature verification. Arcane scans with Trivy, can block updates over severity limits and patches OS packages with Copacetic. It publishes an SBOM for its own releases, not for the images it scans.
list-checks|A Real Approval Queue|Drydock's dedicated Approvals view lets you approve, reject, or defer a pending update with a full audit trail and keyboard shortcuts. Arcane's Updates page only offers apply-now or ignore per item: there's no queue, no defer, no decision log.
bell|Severity-Aware Notifications|Drydock applies all/major/minor/patch/digest thresholds globally across ${STABLE_CAPABILITIES.triggers} native trigger integrations. Arcane can follow semver tags if you opt in, but we found no major, minor or patch notification threshold. Its notification setup documents around a dozen named providers plus a generic webhook.
radio|${STABLE_CAPABILITIES.registries} Registry Providers|Dedicated auth per registry: Docker Hub, GHCR, ECR, GCR, GAR, GitLab, Quay, Harbor, Artifactory, Nexus, and more. Arcane's registry setup is generic credential matching plus first-class ECR token exchange, not a comparable named list.
`,
  highlightIconMap: {
    rotate: RotateCcw,
    "calendar-clock": CalendarClock,
    shield: Shield,
    "list-checks": ListChecks,
    bell: Bell,
    radio: Radio,
  },
  metadataTitle: "Arcane vs Drydock: Container Update Comparison",
  metadataDescription:
    "Arcane is a broader management platform with RBAC. Drydock is a focused update watcher with rollback and security scanning.",
  metadataKeywords: [
    "arcane vs drydock",
    "arcane alternative",
    "getarcane alternative",
    "arcane docker",
    "docker management platform comparison",
    "container update monitoring",
    "docker container updater",
    "arcane replacement",
  ],
  openGraphDescription:
    "Compare Arcane and Drydock. Arcane is a broad Docker management platform with RBAC and Git-based deployment; Drydock is a focused update watcher with rollback and security scanning.",
  twitterDescription:
    "Compare Arcane and Drydock for Docker container management and update monitoring.",
  checked: {
    label: "Arcane v3.5.1",
    href: "https://github.com/getarcaneapp/arcane/tree/v3.5.1",
  },
  competitorName: "Arcane",
  heroTitle: "Arcane vs Drydock",
  heroDescription: (
    <p>
      Arcane is a fast-moving, broad Docker management platform: container and Compose CRUD, Docker
      Swarm cluster management, Git-based stack deployment, RBAC with custom roles and OIDC group
      mapping, and native iOS/Android apps.{" "}
      <strong className="text-neutral-900 dark:text-neutral-200">
        Drydock stays focused on safe, monitored container updates
      </strong>
      : automatic rollback on failed health checks, maintenance windows, pre/post update hooks, a
      dedicated approval queue, and scanning with SBOM and cosign for the images it updates.
    </p>
  ),
  migrationTitle: "Considering Arcane?",
  migrationDescription:
    "Arcane and Drydock solve different problems. If you want a full Docker/Compose/Swarm management UI with RBAC, Git-based deployment and mobile apps, Arcane is built for that. If you want an update-focused watcher with rollback on a failed health check, maintenance windows and update hooks, Drydock is built for that. One Docker command to get started.",
  jsonLdName: "Arcane vs Drydock: Container Update Monitoring Comparison",
} satisfies ComparisonRouteRawConfig;
