import {
  Archive,
  BarChart3,
  Bell,
  ClipboardCheck,
  Container,
  Eye,
  History,
  Layers,
  Lock,
  Network,
  Play,
  Radio,
  RotateCcw,
  ShieldCheck,
  Webhook,
} from "lucide-react";
import { STABLE_CAPABILITIES } from "./site-config.ts";

export type FeatureCategory = "core" | "security" | "integrations" | "operations";

export type Feature = {
  icon: typeof Container;
  title: string;
  color: string;
  bg: string;
  description: string;
  category: FeatureCategory;
};

export type Milestone = {
  version: string;
  title: string;
  status: "released" | "next" | "planned";
  dotColor: string;
  items: string[];
};

export const categoryLabels: Record<
  FeatureCategory,
  { label: string; color: string; border: string }
> = {
  core: { label: "Core", color: "text-blue-600 dark:text-blue-400", border: "border-blue-500/30" },
  security: {
    label: "Security",
    color: "text-rose-600 dark:text-rose-400",
    border: "border-rose-500/30",
  },
  integrations: {
    label: "Integrations",
    color: "text-purple-600 dark:text-purple-400",
    border: "border-purple-500/30",
  },
  operations: {
    label: "Operations",
    color: "text-emerald-600 dark:text-emerald-400",
    border: "border-emerald-500/30",
  },
};

export const features: Feature[] = [
  {
    icon: Container,
    title: "Auto-Discovery",
    color: "text-blue-500 dark:text-blue-400",
    bg: "bg-blue-100 dark:bg-blue-900/50",
    description:
      "Automatically discovers running containers and tracks their image versions without manual configuration.",
    category: "core",
  },
  {
    icon: Radio,
    title: `${STABLE_CAPABILITIES.registries} Registries`,
    color: "text-purple-500 dark:text-purple-400",
    bg: "bg-purple-100 dark:bg-purple-900/50",
    description:
      "Query Docker Hub, GHCR, ECR, GCR, GAR, GitLab, Quay, LSCR, ACR, Harbor, Artifactory, Nexus, and more.",
    category: "integrations",
  },
  {
    icon: Bell,
    title: `${STABLE_CAPABILITIES.triggers} Triggers`,
    color: "text-amber-500 dark:text-amber-400",
    bg: "bg-amber-100 dark:bg-amber-900/50",
    description:
      "Notify via Slack, Discord, Telegram, Teams, SMTP, MQTT, HTTP, Gotify, NTFY, Kafka, and more.",
    category: "integrations",
  },
  {
    icon: Eye,
    title: "Dry-Run Preview",
    color: "text-cyan-500 dark:text-cyan-400",
    bg: "bg-cyan-100 dark:bg-cyan-900/50",
    description:
      "Preview what an update would do before it touches a container. Turn on DRYRUN first, then switch it off when you trust the result.",
    category: "operations",
  },
  {
    icon: Archive,
    title: "Image Backup",
    color: "text-slate-500 dark:text-slate-400",
    bg: "bg-slate-100 dark:bg-slate-900/50",
    description:
      "Keeps the previous image before each update (3 by default, configurable), so you can roll back in one click.",
    category: "operations",
  },
  {
    icon: ShieldCheck,
    title: "Update Bouncer",
    color: "text-red-500 dark:text-red-400",
    bg: "bg-red-100 dark:bg-red-900/50",
    description:
      "Trivy or Grype scanning blocks unsafe updates before they deploy. Adds cosign signature checks and CycloneDX and SPDX SBOMs.",
    category: "security",
  },
  {
    icon: ClipboardCheck,
    title: "Approval Queue",
    color: "text-lime-500 dark:text-lime-400",
    bg: "bg-lime-100 dark:bg-lime-900/50",
    description:
      "Hold updates for a human to approve before anything runs. Available since v1.8.0.",
    category: "operations",
  },
  {
    icon: Network,
    title: "Distributed Agents",
    color: "text-emerald-500 dark:text-emerald-400",
    bg: "bg-emerald-100 dark:bg-emerald-900/50",
    description:
      "Monitor remote Docker hosts via SSE-based agents. Centralized dashboard for all environments.",
    category: "core",
  },
  {
    icon: BarChart3,
    title: "Prometheus Metrics",
    color: "text-orange-500 dark:text-orange-400",
    bg: "bg-orange-100 dark:bg-orange-900/50",
    description:
      "Built-in /metrics endpoint with Grafana dashboard template. Full observability out of the box.",
    category: "core",
  },
  {
    icon: History,
    title: "Audit Log",
    color: "text-teal-500 dark:text-teal-400",
    bg: "bg-teal-100 dark:bg-teal-900/50",
    description:
      "Event-based audit trail with persistent storage. Full REST API and Prometheus counters.",
    category: "security",
  },
  {
    icon: Lock,
    title: "OIDC Authentication",
    color: "text-rose-500 dark:text-rose-400",
    bg: "bg-rose-100 dark:bg-rose-900/50",
    description:
      "Secure your instance with OpenID Connect. Works with Authelia, Auth0, and Authentik.",
    category: "security",
  },
  {
    icon: RotateCcw,
    title: "Auto Rollback",
    color: "text-indigo-500 dark:text-indigo-400",
    bg: "bg-indigo-100 dark:bg-indigo-900/50",
    description:
      "Rolls back on its own when the new container fails its health check. Set dd.rollback.auto=true to keep watching after the update.",
    category: "operations",
  },
  {
    icon: Play,
    title: "Container Actions",
    color: "text-green-500 dark:text-green-400",
    bg: "bg-green-100 dark:bg-green-900/50",
    description:
      "Start, stop, restart and update containers from the UI or API. On by default; set DD_SERVER_FEATURE_CONTAINERACTIONS=false to turn it off.",
    category: "operations",
  },
  {
    icon: Webhook,
    title: "Webhook API",
    color: "text-sky-500 dark:text-sky-400",
    bg: "bg-sky-100 dark:bg-sky-900/50",
    description:
      "Token-authenticated HTTP endpoints for CI/CD integration. Trigger updates on demand.",
    category: "integrations",
  },
  {
    icon: Layers,
    title: "Container Grouping",
    color: "text-violet-500 dark:text-violet-400",
    bg: "bg-violet-100 dark:bg-violet-900/50",
    description:
      "Smart stack detection via compose project or labels. Collapsible groups with batch actions.",
    category: "core",
  },
];

export const roadmap: Milestone[] = [
  {
    version: "v1.0.0",
    title: "Foundation",
    status: "released",
    dotColor:
      "border-emerald-500 bg-emerald-500 text-white dark:border-emerald-400 dark:bg-emerald-400 dark:text-neutral-900",
    items: [
      "TypeScript app foundation",
      "ReDoS and XSS hardening",
      "Vitest migration and broader coverage",
    ],
  },
  {
    version: "v1.1.0",
    title: "Observability",
    status: "released",
    dotColor:
      "border-emerald-500 bg-emerald-500 text-white dark:border-emerald-400 dark:bg-emerald-400 dark:text-neutral-900",
    items: ["Application log viewer", "Agent log source selector", "Container log access"],
  },
  {
    version: "v1.2.0",
    title: "Core Platform",
    status: "released",
    dotColor:
      "border-emerald-500 bg-emerald-500 text-white dark:border-emerald-400 dark:bg-emerald-400 dark:text-neutral-900",
    items: [
      "Audit log and REST API",
      "Image backup and rollback",
      "Container actions and webhooks",
      "Lifecycle hooks, maintenance windows, and metrics",
    ],
  },
  {
    version: "v1.3.0",
    title: "Security Integration",
    status: "released",
    dotColor:
      "border-emerald-500 bg-emerald-500 text-white dark:border-emerald-400 dark:bg-emerald-400 dark:text-neutral-900",
    items: [
      "Trivy vulnerability scanning",
      "Update Bouncer deployment gate",
      "SBOM generation",
      "Cosign signature verification",
    ],
  },
  {
    version: "v1.4.0",
    title: "UI Stack Modernization",
    status: "released",
    dotColor:
      "border-emerald-500 bg-emerald-500 text-white dark:border-emerald-400 dark:bg-emerald-400 dark:text-neutral-900",
    items: [
      "Modern UI shell and command palette",
      "Compose-native YAML-preserving updates",
      "Compose-safe updates and stronger rollback flows",
      "Self-update controller and dashboard customization",
    ],
  },
  {
    version: "v1.4.1",
    title: "Patch & Polish",
    status: "released",
    dotColor:
      "border-emerald-500 bg-emerald-500 text-white dark:border-emerald-400 dark:bg-emerald-400 dark:text-neutral-900",
    items: ["Headless mode", "Maturity-based update policy", "Agent and login polish"],
  },
  {
    version: "v1.5.0",
    title: "Observability & Localization",
    status: "released",
    dotColor:
      "border-emerald-500 bg-emerald-500 text-white dark:border-emerald-400 dark:bg-emerald-400 dark:text-neutral-900",
    items: [
      "Live observability and notification workflows",
      "Dashboard customization and design-system refresh",
      "Localized UI and edge-agent foundation",
      "Bulk scan and update eligibility workflows",
    ],
  },
  {
    version: "v1.5.1",
    title: "Security & Maintenance",
    status: "released",
    dotColor:
      "border-emerald-500 bg-emerald-500 text-white dark:border-emerald-400 dark:bg-emerald-400 dark:text-neutral-900",
    items: [
      "Security, registry, and secret-handling fixes",
      "Maturity gate and maintenance-window reliability",
      "Container detail polish and final i18n coverage",
    ],
  },
  {
    version: "v1.5.2",
    title: "Maturity & Pinned-Tag Reliability",
    status: "released",
    dotColor:
      "border-emerald-500 bg-emerald-500 text-white dark:border-emerald-400 dark:bg-emerald-400 dark:text-neutral-900",
    items: [
      "Recreation-safe maturity policy retention",
      "Pinned-tag digest detection and informational insights",
      "Tag-policy inheritance and visibility refinements",
    ],
  },
  {
    version: "v1.6.0",
    title: "Notifications, Policy & Release Intel",
    status: "released",
    dotColor:
      "border-emerald-500 bg-emerald-500 text-white dark:border-emerald-400 dark:bg-emerald-400 dark:text-neutral-900",
    items: [
      "Notification templates and preferences",
      "Declarative and maturity policy workflows",
      "Dashboard, responsive table/card views, and consistent resource-action toolbars",
    ],
  },
  {
    version: "v1.6.1",
    title: "Previous stable release (final 1.6 line)",
    status: "released",
    dotColor:
      "border-emerald-500 bg-emerald-500 text-white dark:border-emerald-400 dark:bg-emerald-400 dark:text-neutral-900",
    items: ["Stable maintenance and security fixes from the 1.6.1 candidate train"],
  },
  {
    version: "v1.7.0",
    title: "Smart Updates & UX (GA 2026-10-19)",
    status: "released",
    dotColor:
      "border-emerald-500 bg-emerald-500 text-white dark:border-emerald-400 dark:bg-emerald-400 dark:text-neutral-900",
    items: [
      "Dependency-aware update ordering",
      "Per-action update policy",
      "Keyboard shortcuts and PWA",
      "Legacy DD_TRIGGER_* variables removed",
    ],
  },
  {
    version: "v1.7.1",
    title: "Maintenance & security fixes (GA 2026-11-11)",
    status: "released",
    dotColor:
      "border-emerald-500 bg-emerald-500 text-white dark:border-emerald-400 dark:bg-emerald-400 dark:text-neutral-900",
    items: [
      "Container recreation fixes",
      "Environment-secret redaction",
      "Runtime security updates",
    ],
  },
  {
    version: "v1.8.0",
    title: "Fleet Management & Live Config (GA 2026-12-07)",
    status: "released",
    dotColor:
      "border-emerald-500 bg-emerald-500 text-white dark:border-emerald-400 dark:bg-emerald-400 dark:text-neutral-900",
    items: [
      "SQLite store with one-time JSON import",
      "Approval queue and bulk decisions",
      "drydock.yml configuration with live editors",
      "Scoped API keys and TOTP two-factor login",
    ],
  },
  {
    version: "v1.8.1",
    title: "Dependency security updates (GA 2026-12-14)",
    status: "released",
    dotColor:
      "border-emerald-500 bg-emerald-500 text-white dark:border-emerald-400 dark:bg-emerald-400 dark:text-neutral-900",
    items: [
      "ws update for the Portwing pre-auth crash (GHSA-37g9-w4hg-h9qr)",
      "fast-xml-parser update",
      "openssl and busybox base package updates",
      "No code changes from v1.8.0",
    ],
  },
  {
    version: "v1.8.2",
    title: "Registry lookup and runtime security fixes (GA 2026-12-27)",
    status: "released",
    dotColor:
      "border-emerald-500 bg-emerald-500 text-white dark:border-emerald-400 dark:bg-emerald-400 dark:text-neutral-900",
    items: [
      "Registry lookup labels baked into an image are ignored",
      "Node.js 24.24.0 and a newer BusyBox base package",
      "semver update for GHSA-rfgr-cjwv-66j6",
    ],
  },
  {
    version: "v1.9.0",
    title: "Policy depth & Ecosystem (GA 2026-12-27)",
    status: "released",
    dotColor:
      "border-emerald-500 bg-emerald-500 text-white dark:border-emerald-400 dark:bg-emerald-400 dark:text-neutral-900",
    items: [
      "Per-update-type candidates and running-version ceilings",
      "Watcher include/exclude filters and a file watcher provider",
      "Container state alerts, quiet hours and silences",
      "Audit actor, OIDC sign-in allowlist and security fast lane",
      "GitHub dispatch and GitLab pipeline rebuild triggers",
      "Admin user management and role-aware controls",
      "WUD and Watchtower migration improvements",
    ],
  },
  {
    version: "v1.10.0-rc.3",
    title: "Workload tools (RC, testing only)",
    status: "next",
    dotColor:
      "border-orange-400 bg-orange-50 text-orange-500 dark:border-orange-500 dark:bg-orange-950 dark:text-orange-400",
    items: [
      "Landed: image builds",
      "Landed: volume browser API, network graph and GPU monitoring",
      "Landed: experimental cross-host dependency updates and restarts (opt-in)",
      "Landed: preview and stage shared Compose image tags in an env file without redeploying",
      "Landed: Containers search with autocomplete and removable filter chips",
      "Landed: saved searches, CPU and memory alerts, and update delays by release type",
      "Landed: Compose health checks and rollback recovery",
    ],
  },
  {
    version: "v2.0+",
    title: "Platform Expansion & Beyond",
    status: "planned",
    dotColor:
      "border-rose-400 bg-rose-50 text-rose-500 dark:border-rose-500 dark:bg-rose-950 dark:text-rose-400",
    items: ["Swarm and Kubernetes watchers", "Web terminal", "LDAP/AD"],
  },
];

export function getRoadmapHead(milestones: Milestone[] = roadmap): Milestone | undefined {
  return (
    milestones.findLast((milestone) => milestone.status === "next") ??
    milestones.findLast((milestone) => milestone.status === "released")
  );
}
