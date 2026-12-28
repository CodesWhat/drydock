import { Bell, GitBranch, Network, Radio, RotateCcw, Shield } from "lucide-react";
import type { ComparisonRouteRawConfig } from "@/lib/comparison-route-data/types";
import { ROLE_DESCRIPTION, STABLE_CAPABILITIES } from "../site-config";

const wudRegistryCount = 25;
const wudTriggerCount = 33;

function countWinner(drydock: number, wud: number) {
  if (drydock === wud) return "tie";
  return drydock > wud ? "self" : "competitor";
}

export const wudComparisonRouteData = {
  slug: "wud",
  comparisonTable: `
Project status|Actively maintained|Actively maintained|tie
Language|TypeScript|TypeScript (full ESM)|tie
Web UI|Yes|Yes (redesigned)|tie
Auto-update containers|Yes|Yes|tie
Docker Compose updates|Yes|Yes, with multi-network support|self
Registry providers|${wudRegistryCount}|${STABLE_CAPABILITIES.registries}|${countWinner(STABLE_CAPABILITIES.registries, wudRegistryCount)}
Trigger integrations|${wudTriggerCount} triggers|${STABLE_CAPABILITIES.triggers} native trigger integrations|${countWinner(STABLE_CAPABILITIES.triggers, wudTriggerCount)}
Security scanning|None|Trivy or Grype + SBOM + cosign verification|self
OIDC authentication|OIDC supported (Authelia, Auth0, Authentik)|Authelia, Auth0, Authentik|tie
REST API|Yes|Yes (expanded)|self
Prometheus metrics|Yes|Yes + Grafana dashboard template|self
MQTT / Home Assistant|Yes|Yes|tie
Image backup & rollback|Partial: rolls back a failed update on HEALTHCHECK, keeps no image backup|Pre-update image backup with retention + auto rollback|self
Container grouping|Yes|Yes (enhanced with batch actions)|self
Lifecycle hooks|Yes (pre/post, with exec)|Pre/post-update shell commands|tie
Webhook API|Partial: registry push checks, not a general CI API|Token-authenticated webhooks for CI/CD|self
Container actions|Partial: manual update button covers updates only|Start/stop/restart/update from UI/API|self
Distributed agents|Multi-host via Docker TCP API|SSE-based agents (no exposed Docker API required)|self
Audit log|No|Yes, with REST API & Prometheus counter|self
Semver-aware updates|Yes|Yes|tie
Container log viewer|None|Yes, with level filtering & auto-fetch|self
Test framework|Jest|Vitest 4|self
License|MIT|MIT|tie
RBAC / multi-user roles|Yes (admin, read-write, read-only)|${ROLE_DESCRIPTION}|${STABLE_CAPABILITIES.roles ? "tie" : "competitor"}
One-shot CI mode|Yes (--fail-on-update exit code)|Yes (drydock scan, exit codes 0 none, 3 updates, 1 failure, 2 usage, 4 timeout)|tie
Swarm / Kubernetes / Nomad watchers|Partial (watch-only except Nomad)|No|competitor
Scoped API tokens|Yes|Yes|tie
Dependency-aware update ordering|Yes (compose depends_on, 9.10.0)|Yes (compose depends_on and same-host dependency graph)|tie
Approval queue|No|Yes, approve, reject or defer with the digest bound to the decision|self
Security gate|None|Yes, a scan result can block the update before it runs|self
Release-count maturity|Separate tag cool-down and candidate digest options|One maturity clock, by release count or age|self
`,
  highlightsTable: `
git-branch|Migration Command|A built-in config migrate command previews, then rewrites your WUD_* variables and the supported wud.* labels to DD_* and dd.*. Review any wud.* label it leaves in place, such as wud.rollback.enable.
shield|Security Scanning|Trivy or Grype vulnerability scanning, SBOM generation (CycloneDX & SPDX), cosign signature verification, and Update Bouncer to block vulnerable deploys — none of which WUD includes.
network|Distributed Agents|Monitor remote Docker hosts via lightweight SSE-based agents with a centralized dashboard — no need to expose the Docker API over TCP. WUD supports multiple Docker hosts too, but requires the remote Docker API to be exposed over TCP or TLS.
radio|${STABLE_CAPABILITIES.registries} Registry Providers|Docker Hub, GHCR, ECR, GCR, GAR, GitLab, Quay, Harbor, Artifactory, Nexus, and more, each with its own auth. WUD lists ${wudRegistryCount} providers (as of November 2026).
rotate|Rollback & Backup|Pre-update image backups with configurable retention, plus automatic rollback on health check failure. WUD also rolls back a failed update on HEALTHCHECK but keeps no image backup.
bell|Trigger Services|${STABLE_CAPABILITIES.triggers} trigger integrations including Google Chat, Matrix, Mattermost, and Microsoft Teams (Adaptive Cards). WUD lists ${wudTriggerCount} (as of November 2026).
`,
  highlightIconMap: {
    "git-branch": GitBranch,
    shield: Shield,
    network: Network,
    radio: Radio,
    rotate: RotateCcw,
    bell: Bell,
  },
  metadataTitle: "WUD Alternative: Drydock vs WUD",
  metadataDescription:
    "Drydock and WUD compared. Drydock adds vulnerability scanning, an approval queue, image backup and rollback. Both have a one-shot CI mode.",
  metadataKeywords: [
    "wud vs drydock",
    "what's up docker vs drydock",
    "whats up docker alternative",
    "wud alternative",
    "wud docker",
    "container update monitoring",
    "docker container updater",
    "what's up docker replacement",
  ],
  openGraphDescription:
    "Compare What's Up Docker (WUD) and Drydock: security scanning, agents, audit logging and rollback, plus where WUD is ahead.",
  twitterDescription:
    "Compare What's Up Docker (WUD) and Drydock: security scanning, agents, audit logging and rollback, plus where WUD is ahead.",
  competitorName: "WUD",
  heroTitle: "WUD vs Drydock",
  heroDescription: (
    <p>
      <strong className="text-neutral-900 dark:text-neutral-200">
        What&apos;s Up Docker (WUD)
      </strong>{" "}
      is the closest alternative to Drydock. Both watch your containers and update them on your
      terms. Drydock adds security scanning, distributed agents, audit logging, and rollback. Both
      have a one-shot CI mode.
    </p>
  ),
  migrationTitle: "Coming from WUD?",
  migrationDescription:
    'Mount the folder with your Compose and .env files into a one-off container and preview with: docker run --rm -v "$PWD":/work -w /work codeswhat/drydock node /home/node/app/dist/index.js config migrate --dry-run --file compose.yml (repeat --file for more files). Rerun without --dry-run to rewrite them. It maps WUD_* variables and the supported wud.* labels to DD_* and dd.*; review any wud.* label it leaves in place, such as wud.rollback.enable. Since v1.6, Drydock no longer reads WUD_* or wud.* at runtime.',
  jsonLdName: "WUD vs Drydock — Container Update Monitoring Comparison",
} satisfies ComparisonRouteRawConfig;
