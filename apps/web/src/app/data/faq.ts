import { isPreReleaseDocsLine, STABLE_CAPABILITIES } from "../../lib/site-config.ts";

export const faqItems: Array<{ question: string; answer: string }> = [
  {
    question: "How does Drydock detect when a container image has a newer version?",
    answer:
      "On every poll cycle Drydock reads the image reference and current digest from each watched container, then queries the upstream registry for available tags. It applies your per-container tag filters (dd.tag.include / dd.tag.exclude regex patterns compiled with re2js for linear-time evaluation) and semantic-version ordering to determine the latest eligible tag. If the latest digest differs from the running one, the container is flagged as having an available update. SSE keeps connected browser sessions in sync in real time without polling on the client side.",
  },
  {
    question: "How do I automatically update Docker containers with Drydock?",
    answer:
      "Drydock is monitor-first: with no action trigger it only reports what's outdated, and updates start when you add one. Use the docker action (DD_ACTION_DOCKER_LOCAL_*) for containers started with docker run, or the dockercompose action (DD_ACTION_DOCKERCOMPOSE_<NAME>_FILE, with the compose file mounted writable) for Compose stacks. The docker action defaults to AUTO=oninclude, so only containers labeled dd.action.include=docker.local update on their own. Set DD_ACTION_DOCKER_LOCAL_AUTO=true to cover every watched container. Start with DD_ACTION_DOCKER_LOCAL_DRYRUN=true to preview before real updates. Before each update Drydock keeps a backup of the previous image (DD_ACTION_DOCKER_LOCAL_BACKUPCOUNT, default 3) and rolls back if the new container fails its health check. Add dd.rollback.auto=true to keep watching health after the update finishes. If you use a socket proxy, it needs POST=1 and NETWORKS=1. Step by step: getdrydock.com/docs/getting-started#enable-auto-updates-optional.",
  },
  {
    question: "Which container registries does Drydock support?",
    answer: `Drydock ${STABLE_CAPABILITIES.line} supports ${STABLE_CAPABILITIES.registries} registry providers, including Docker Hub, GitHub Container Registry (GHCR), Amazon ECR, Google Container Registry (GCR), Google Artifact Registry (GAR), GitLab Registry, Red Hat Quay, LinuxServer Container Registry (LSCR), Azure Container Registry (ACR), Harbor, JFrog Artifactory, Sonatype Nexus, Gitea, Forgejo, Codeberg and a generic private-registry provider for anything that speaks HTTP Basic or bearer token auth. TLS customization (CA file, insecure skip-verify) is available on every provider.`,
  },
  {
    question: "What is the difference between a notification and an action trigger?",
    answer:
      "Notifications (DD_NOTIFICATION_* env vars) send a message when an update is detected, Slack, Discord, Telegram, Microsoft Teams, SMTP, Gotify, NTFY, MQTT, Kafka, HTTP webhooks, and more. Actions (DD_ACTION_* env vars) execute the update: the docker action re-pulls and restarts the container, dockercompose runs docker compose pull/up on your stack, portainer re-pulls and redeploys the container through the Portainer API, and command invokes an arbitrary shell script. You can combine both in the same pipeline, notify a channel and apply the update. Note: DD_TRIGGER_* was removed in v1.7.0 and now fails startup with an error naming each offending variable and its DD_ACTION_* or DD_NOTIFICATION_* replacement; always use those canonical prefixes.",
  },
  {
    question: "How do I control which containers Drydock watches and which tags it considers?",
    answer:
      "Drydock watches every container by default. Add dd.watch=false to opt a container out, or set DD_WATCHER_{name}_WATCHBYDEFAULT=false to flip that watcher to opt-in mode, where only containers labeled dd.watch=true are watched. Drydock checks dd.tag.include and dd.tag.exclude against raw registry tags before applying dd.tag.transform. For example, dd.tag.include=^\\d+\\.\\d+\\.\\d+$ keeps tags like 1.2.3 and skips v1.2.3 even if your transform would remove the v. Drydock transforms the current tag and each remaining candidate for comparison. dd.display.name overrides the container name shown in the dashboard, and dd.group groups containers into collapsible stacks.",
  },
  {
    question: "What is the controller-agent architecture and when do I need it?",
    answer:
      "A Drydock instance can run as a controller (hosts the REST API and dashboard), an agent (runs watchers and triggers on a remote Docker host), or both. Agents stream container events back to the controller over SSE, so you can monitor containers spread across multiple hosts or cloud environments from a single dashboard — no raw Docker socket needs to be exposed across the network. A single-host setup runs everything in one container; add agents with DD_AGENT_* variables when you need to reach remote hosts.",
  },
  {
    question: "How does Drydock compare to Watchtower?",
    answer:
      "Watchtower auto-updates containers on a schedule with minimal config and no UI, and it was archived in December 2025. Drydock is an update management platform: it detects what is available, shows you a dashboard, lets you preview and approve changes, backs up images before applying them, and rolls back automatically if the new container fails its health check. It also adds security scanning (Grype/Trivy CVEs, SBOM generation, Cosign signature verification) and per-container update policies. If you want silent automatic updates, Watchtower is simpler. If you want visibility, control, security gates, and notification integrations, Drydock fits better.",
  },
  {
    question: "Does Drydock support vulnerability scanning and image signature verification?",
    answer: `Yes. Trivy or Grype scans images for vulnerabilities. Set DD_SECURITY_SCANNER to grype, trivy or both. When enabled, Trivy or Syft generates a software bill of materials (SBOM). You can scan a single container on demand from the dashboard. In v1.8, the Cosign signature policy is global. Set DD_SECURITY_VERIFY_SIGNATURES=true to block updates if signature verification fails. ${isPreReleaseDocsLine("v1.9") ? "The v1.9 release candidate adds" : "Starting with v1.9, you can use"} per-container settings to verify a signing identity and OIDC issuer or a public key.`,
  },
  {
    question: "Does Drydock need full access to my Docker socket?",
    answer:
      "No. The recommended setup puts a socket proxy (tecnativa/docker-socket-proxy or sockguard) in front of the socket, so Drydock only reaches the Docker API endpoints you allow. Read-only watching needs CONTAINERS, IMAGES, EVENTS, SERVICES and INFO. Add POST=1 and NETWORKS=1 only if you want container actions and auto-updates. Mounting /var/run/docker.sock directly works for a quick local try, but it hands Drydock the whole Docker API.",
  },
  {
    question: "Is Drydock open source, and how do I get started?",
    answer:
      "Drydock is MIT licensed and free to self-host. The fastest path is a single docker run mounting /var/run/docker.sock and setting DD_WATCHER_LOCAL_SOCKET=/var/run/docker.sock plus DD_ANONYMOUS_AUTH_CONFIRM=true for a quick local trial — the dashboard is available on port 3000. For production, use Docker Compose with a persistent volume at /store for the database and add a notification trigger such as DD_NOTIFICATION_SLACK_* for update alerts. Authentication (OIDC via Authelia/Auth0/Authentik, the built-in username/password, or an explicit anonymous opt-in) is required — without one configured the instance fails closed, API requests return 401, and /health returns 503. Full configuration docs are at getdrydock.com/docs.",
  },
];
