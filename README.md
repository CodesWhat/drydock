<div align="center">

<p><strong>English</strong> · <a href="README.es.md">Español</a> · <a href="README.pl.md">Polski</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.tr.md">Türkçe</a></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/whale-logo-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/whale-logo.png" />
  <img src="docs/assets/whale-logo.png" alt="drydock" width="180">
</picture>

<a id="drydock"></a>
<h1>drydock</h1>

**See which of your Docker containers have updates, what changed, and apply them when you're ready.**

<p>
  <a href="https://github.com/CodesWhat/drydock/releases"><img src="https://img.shields.io/github/v/release/CodesWhat/drydock?include_prereleases&label=release" alt="Release"></a>
  <a href="https://hub.docker.com/r/codeswhat/drydock"><img src="https://img.shields.io/docker/pulls/codeswhat/drydock?logo=docker&logoColor=white&label=Docker+Hub" alt="Docker Hub pulls"></a>
  <a href="https://github.com/CodesWhat/drydock/actions/workflows/ci-verify.yml"><img src="https://github.com/CodesWhat/drydock/actions/workflows/ci-verify.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://codecov.io/gh/CodesWhat/drydock"><img src="https://codecov.io/gh/CodesWhat/drydock/graph/badge.svg" alt="Coverage"></a>
  <a href="https://securityscorecards.dev/viewer/?uri=github.com/CodesWhat/drydock"><img src="https://img.shields.io/ossf-scorecard/github.com/CodesWhat/drydock?label=openssf+scorecard&style=flat" alt="OpenSSF Scorecard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/CodesWhat/drydock" alt="License"></a>
</p>

[Website](https://getdrydock.com/) · [Live demo](https://demo.getdrydock.com) · [Docs](https://getdrydock.com/docs) · [Changelog](CHANGELOG.md) · [Discord](https://discord.gg/mWHCPJRzSx)

<img src="docs/assets/drydock-demo.gif" alt="Drydock detecting and applying a container update" width="880">

</div>

<h2 id="quick-start">Quick start</h2>

This setup puts a socket proxy between Drydock and Docker, so Drydock never gets the full Docker socket.

```yaml
services:
  drydock:
    image: codeswhat/drydock
    depends_on:
      socket-proxy:
        condition: service_healthy
    volumes:
      - drydock-store:/store
    environment:
      - DD_WATCHER_LOCAL_HOST=socket-proxy
      - DD_WATCHER_LOCAL_PORT=2375
      - DD_AUTH_BASIC_ADMIN_USER=admin
      - "DD_AUTH_BASIC_ADMIN_HASH=<paste-argon2id-hash>"
    ports:
      - 3000:3000

  socket-proxy:
    image: tecnativa/docker-socket-proxy
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
    environment:
      - CONTAINERS=1
      - IMAGES=1
      - EVENTS=1
      - SERVICES=1
      - INFO=1          # Required for daemon identity detection (notification prefixes)
      # Add POST=1 and NETWORKS=1 for container actions and auto-updates
    healthcheck:
      test: wget --spider http://localhost:2375/version || exit 1
      interval: 5s
      timeout: 3s
      retries: 3
      start_period: 5s
    restart: unless-stopped

volumes:
  drydock-store:
```

Make the password hash with the `argon2` CLI, and change every `$` in it to `$$` before you paste it into the Compose file:

```bash
echo -n "yourpassword" | argon2 $(openssl rand -base64 32) -id -m 16 -t 3 -p 4 -l 64 -e
```

Run `docker compose up -d`, open `http://localhost:3000` and sign in as `admin`.

The [quick start guide](https://getdrydock.com/docs/quickstart) also covers `docker run`, direct socket mounts and reverse proxies. There are separate guides for [other socket proxies](https://getdrydock.com/docs/guides/socket-proxy), including our own [sockguard](https://github.com/CodesWhat/sockguard), and for [OIDC and anonymous access](https://getdrydock.com/docs/configuration/authentications).

> [!WARNING]
> **Upgrading?** Stop Drydock and back up the whole `/store` directory first. v1.8 moved the store to SQLite, so going back to v1.7 needs that backup. Coming from 1.5 or earlier, set up authentication before you upgrade or protected API requests return `401`. [`DEPRECATIONS.md`](DEPRECATIONS.md) lists every breaking change.

<h2 id="features">Features</h2>

- **Tells you before it touches anything.** Each update is marked major, minor, patch or digest, and nothing changes until you allow it.
- **Updates containers and Compose stacks.** By hand, automatically or through an approval queue, in dependency order.
- **Rolls back.** It keeps a backup of the old image. Set `dd.rollback.auto=true` and it restores that backup when the health check fails.
- **Blocks unsafe images.** [Set up a scanner](https://getdrydock.com/docs/configuration/security) and Grype or Trivy checks the new image first. It can also check cosign signatures and export an SBOM.
- **Follows your rules.** Filter tags by regex, wait until a release is a few days old, or keep automatic updates to a maintenance window.
- **Watches your GPUs.** It reads NVIDIA and AMD GPU exporters for utilization, memory, temperature and power, and can alert you when a GPU runs hot or full.
- **Covers remote hosts.** Agents report to one dashboard, and [Portwing](https://github.com/CodesWhat/portwing) can dial out so no inbound port is needed.
- **Fits your setup.** REST API, webhooks, Prometheus metrics, Home Assistant over MQTT, OIDC, two-factor sign-in, and a UI in 17 languages.

<p align="center">
  <img src="docs/assets/drydock-dashboard-light.png" alt="Dashboard in the light theme" width="49%">
  <img src="docs/assets/drydock-dashboard-dark.png" alt="Dashboard in the dark theme" width="49%">
</p>

<h2 id="supported-integrations">Integrations</h2>

**[27 registries](https://getdrydock.com/docs/configuration/registries):** Docker Hub · GHCR · ECR · ACR · GCR · GAR · GitLab · Quay · LSCR · Harbor · Artifactory · Nexus · Gitea · Forgejo · Codeberg · MAU · TrueForge · Custom · DOCR · DHI · IBM Cloud · Oracle Cloud · Alibaba Cloud · Elastic\* · Linode\* · Scaleway\* · ProGet\*

**[28 notification channels](https://getdrydock.com/docs/configuration/triggers):** Apprise · Discord · Google Chat · Gotify · HTTP · IFTTT · Kafka · Matrix · Mattermost · MQTT · MS Teams · NTFY · Pushover · Rocket.Chat · Slack · SMTP · Telegram · AMQP\* · Bark\* · NATS\* · Opsgenie\* · PagerDuty\* · Prowl\* · Signal\* · Uptime Kuma\* · WhatsApp\* · XMPP\* · Zulip\*

**[4 update actions](https://getdrydock.com/docs/configuration/triggers):** Docker · Docker Compose · Portainer · Command

**[2 CI triggers](https://getdrydock.com/docs/configuration/triggers):** GitHub Dispatch\* · GitLab Pipeline\*

\* From v1.9.

<h2 id="feature-comparison">Comparing or switching</h2>

- See how Drydock compares with [WUD](https://getdrydock.com/compare/wud), [Watchtower](https://getdrydock.com/compare/watchtower), [Diun](https://getdrydock.com/compare/diun), [Portainer](https://getdrydock.com/compare/portainer), [Komodo](https://getdrydock.com/compare/komodo), [Arcane](https://getdrydock.com/compare/arcane), [Dockhand](https://getdrydock.com/compare/dockhand) and [others](https://getdrydock.com/compare).
- **From WUD:** Drydock no longer reads `WUD_*` variables or `wud.*` labels. [Convert them with one command](https://getdrydock.com/docs/quickstart#migrating-from-wud) before you start it.
- **From Watchtower:** [preview the label changes against your Compose file](https://getdrydock.com/docs/guides/migrating-from-watchtower#convert-your-compose-files).

<h2 id="roadmap">Roadmap</h2>

| Version | Status | What it's about |
| --- | --- | --- |
| **v1.8** | Stable | SQLite store, approval queue, `drydock.yml`, group policies, API keys, two-factor sign-in |
| **v1.9** | Stable | User accounts and roles, state alerts, quiet hours, WUD and Watchtower migration tools, more providers |
| **v1.10** | Release candidate | [Image builds](https://github.com/CodesWhat/drydock/discussions/1460), volume browser, network graph, GPU monitoring, [cross-host dependencies](https://github.com/CodesWhat/drydock/discussions/219), [Compose image tags in env files](https://github.com/CodesWhat/drydock/discussions/1831), [container search filters](https://github.com/CodesWhat/drydock/discussions/1502) |
| **v1.11** | In development | [Upgrade one major version at a time](https://github.com/CodesWhat/drydock/issues/1496), Compose health checks and rollback recovery. Saved searches, CPU and memory alerts, separate patch, minor and major update delays |
| **v2.0+** | Planned | Swarm and Kubernetes watchers, web terminal, LDAP/AD |

This covers the next year, through October 2027. Every release is in [`CHANGELOG.md`](CHANGELOG.md) and on the [releases page](https://github.com/CodesWhat/drydock/releases).

<h2 id="contributing">Contributing</h2>

Bug reports, fixes, docs and new trigger providers are all welcome. Open a PR even if it's rough. [`CONTRIBUTING.md`](CONTRIBUTING.md) covers setup and how PRs get finished.

<h2 id="community-support">Community and support</h2>

Report bugs in [issues](https://github.com/CodesWhat/drydock/issues), bring questions and ideas to [discussions](https://github.com/CodesWhat/drydock/discussions), or chat on [Discord](https://discord.gg/mWHCPJRzSx). Report security problems through [`SECURITY.md`](SECURITY.md). Project policies are in [`GOVERNANCE.md`](GOVERNANCE.md), [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) and [`SECURITY-ASSURANCE.md`](SECURITY-ASSURANCE.md).

Thanks to [@RK62](https://github.com/RK62), [@flederohr](https://github.com/flederohr), [@rj10rd](https://github.com/rj10rd), [@larueli](https://github.com/larueli), [@Waler](https://github.com/Waler), [@ElVit](https://github.com/ElVit), [@begunfx](https://github.com/begunfx) and [@Ra72xx](https://github.com/Ra72xx) for testing release candidates.

<div align="center">
  <a href="https://www.star-history.com/?repos=CodesWhat%2Fdrydock&type=timeline&legend=top-left">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&theme=dark&legend=top-left" />
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&legend=top-left" />
      <img alt="Star history for CodesWhat/drydock" src="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&legend=top-left" width="600" />
    </picture>
  </a>
</div>

<h2 id="license">License</h2>

[MIT](LICENSE). Drydock began as a fork of WUD (What's Up Docker), copyright 2019 Manfred Martin, also MIT. The attribution is in the `NOTICE` file. Made by [CodesWhat](https://codeswhat.com).
