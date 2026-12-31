<div align="center">

<p><a href="README.md">English</a> · <a href="README.es.md">Español</a> · <a href="README.pl.md">Polski</a> · <a href="README.zh-CN.md">简体中文</a> · <strong>Deutsch</strong> · <a href="README.fr.md">Français</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.tr.md">Türkçe</a></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/whale-logo-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/whale-logo.png" />
  <img src="docs/assets/whale-logo.png" alt="drydock" width="180">
</picture>

<a id="drydock"></a>
<h1>drydock</h1>

**Sehen Sie, für welche Ihrer Docker-Container es Updates gibt und was sich geändert hat. Spielen Sie sie ein, wenn Sie so weit sind.**

<p>
  <a href="https://github.com/CodesWhat/drydock/releases"><img src="https://img.shields.io/github/v/release/CodesWhat/drydock?include_prereleases&label=release" alt="Release"></a>
  <a href="https://hub.docker.com/r/codeswhat/drydock"><img src="https://img.shields.io/docker/pulls/codeswhat/drydock?logo=docker&logoColor=white&label=Docker+Hub" alt="Downloads von Docker Hub"></a>
  <a href="https://github.com/CodesWhat/drydock/actions/workflows/ci-verify.yml"><img src="https://github.com/CodesWhat/drydock/actions/workflows/ci-verify.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://codecov.io/gh/CodesWhat/drydock"><img src="https://codecov.io/gh/CodesWhat/drydock/graph/badge.svg" alt="Abdeckung"></a>
  <a href="https://securityscorecards.dev/viewer/?uri=github.com/CodesWhat/drydock"><img src="https://img.shields.io/ossf-scorecard/github.com/CodesWhat/drydock?label=openssf+scorecard&style=flat" alt="OpenSSF Scorecard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/CodesWhat/drydock" alt="Lizenz"></a>
</p>

[Website](https://getdrydock.com/) · [Live-Demo](https://demo.getdrydock.com) · [Dokumentation](https://getdrydock.com/docs) · [Änderungsprotokoll](CHANGELOG.md) · [Discord](https://discord.gg/mWHCPJRzSx)

<img src="docs/assets/drydock-demo.gif" alt="Drydock erkennt ein Container-Update und spielt es ein" width="880">

</div>

<h2 id="quick-start">Schnellstart</h2>

Dieses Setup schaltet einen Socket-Proxy zwischen Drydock und Docker. So bekommt Drydock nie den vollen Docker-Socket.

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

Erzeugen Sie den Passwort-Hash mit der `argon2`-CLI. Ändern Sie darin jedes `$` in `$$`, bevor Sie ihn in die Compose-Datei einfügen:

```bash
echo -n "yourpassword" | argon2 $(openssl rand -base64 32) -id -m 16 -t 3 -p 4 -l 64 -e
```

Führen Sie `docker compose up -d` aus, öffnen Sie `http://localhost:3000` und melden Sie sich als `admin` an.

Die [Schnellstart-Anleitung](https://getdrydock.com/docs/quickstart) behandelt auch `docker run`, direkt eingebundene Sockets und Reverse-Proxys. Eigene Anleitungen gibt es für [andere Socket-Proxys](https://getdrydock.com/docs/guides/socket-proxy), darunter unser eigener [sockguard](https://github.com/CodesWhat/sockguard), und für [OIDC und anonymen Zugriff](https://getdrydock.com/docs/configuration/authentications).

> [!WARNING]
> **Sie aktualisieren?** Stoppen Sie zuerst Drydock und sichern Sie das gesamte Verzeichnis `/store`. v1.8 hat den Store auf SQLite umgestellt. Für den Weg zurück zu v1.7 brauchen Sie diese Sicherung. Wenn Sie von 1.5 oder älter kommen, richten Sie vor dem Upgrade die Authentifizierung ein, sonst werden geschützte API-Anfragen mit `401` beantwortet. [`DEPRECATIONS.md`](DEPRECATIONS.md) listet alle inkompatiblen Änderungen auf.

<h2 id="features">Funktionen</h2>

- **Sagt Bescheid, bevor etwas angefasst wird.** Jedes Update ist als Major, Minor, Patch oder Digest markiert, und nichts ändert sich, bevor Sie es erlauben.
- **Aktualisiert Container und Compose-Stacks.** Manuell, automatisch oder über eine Freigabe-Warteschlange, in der Reihenfolge der Abhängigkeiten.
- **Macht Updates rückgängig.** Drydock sichert das alte Image. Mit `dd.rollback.auto=true` stellt es diese Sicherung wieder her, wenn der Healthcheck fehlschlägt.
- **Blockiert unsichere Images.** [Richten Sie einen Scanner ein](https://getdrydock.com/docs/configuration/security), dann prüft Grype oder Trivy zuerst das neue Image. Drydock kann auch cosign-Signaturen prüfen und eine SBOM exportieren.
- **Folgt Ihren Regeln.** Filtern Sie Tags per Regex, warten Sie, bis ein Release ein paar Tage alt ist, oder beschränken Sie automatische Updates auf ein Wartungsfenster.
- **Behält deine GPUs im Blick.** Drydock liest Auslastung, Speicher, Temperatur und Leistungsaufnahme aus NVIDIA- und AMD-GPU-Exportern und kann dich warnen, wenn eine GPU ausgelastet ist oder zu heiß wird.
- **Deckt Remote-Hosts ab.** Agents melden an ein gemeinsames Dashboard, und [Portwing](https://github.com/CodesWhat/portwing) kann die Verbindung selbst aufbauen, sodass kein eingehender Port nötig ist.
- **Passt in Ihr Setup.** REST-API, Webhooks, Prometheus-Metriken, Home Assistant über MQTT, OIDC, Zwei-Faktor-Anmeldung und eine Oberfläche in 17 Sprachen.

<p align="center">
  <img src="docs/assets/drydock-dashboard-light.png" alt="Dashboard im hellen Design" width="49%">
  <img src="docs/assets/drydock-dashboard-dark.png" alt="Dashboard im dunklen Design" width="49%">
</p>

<h2 id="supported-integrations">Integrationen</h2>

**[27 Registries](https://getdrydock.com/docs/configuration/registries):** Docker Hub · GHCR · ECR · ACR · GCR · GAR · GitLab · Quay · LSCR · Harbor · Artifactory · Nexus · Gitea · Forgejo · Codeberg · MAU · TrueForge · Custom · DOCR · DHI · IBM Cloud · Oracle Cloud · Alibaba Cloud · Elastic\* · Linode\* · Scaleway\* · ProGet\*

**[28 Benachrichtigungskanäle](https://getdrydock.com/docs/configuration/triggers):** Apprise · Discord · Google Chat · Gotify · HTTP · IFTTT · Kafka · Matrix · Mattermost · MQTT · MS Teams · NTFY · Pushover · Rocket.Chat · Slack · SMTP · Telegram · AMQP\* · Bark\* · NATS\* · Opsgenie\* · PagerDuty\* · Prowl\* · Signal\* · Uptime Kuma\* · WhatsApp\* · XMPP\* · Zulip\*

**[4 Update-Aktionen](https://getdrydock.com/docs/configuration/triggers):** Docker · Docker Compose · Portainer · Command

**[2 CI-Trigger](https://getdrydock.com/docs/configuration/triggers):** GitHub Dispatch\* · GitLab Pipeline\*

\* Ab v1.9.

<h2 id="feature-comparison">Vergleichen oder wechseln</h2>

- So schneidet Drydock im Vergleich mit [WUD](https://getdrydock.com/compare/wud), [Watchtower](https://getdrydock.com/compare/watchtower), [Diun](https://getdrydock.com/compare/diun), [Portainer](https://getdrydock.com/compare/portainer), [Komodo](https://getdrydock.com/compare/komodo), [Arcane](https://getdrydock.com/compare/arcane), [Dockhand](https://getdrydock.com/compare/dockhand) und [anderen](https://getdrydock.com/compare) ab.
- **Von WUD:** Drydock liest keine `WUD_*`-Variablen und keine `wud.*`-Labels mehr. [Konvertieren Sie sie mit einem einzigen Befehl](https://getdrydock.com/docs/quickstart#migrating-from-wud), bevor Sie Drydock starten.
- **Von Watchtower:** [Prüfen Sie die Label-Änderungen vorab anhand Ihrer Compose-Datei](https://getdrydock.com/docs/guides/migrating-from-watchtower#convert-your-compose-files).

<h2 id="roadmap">Roadmap</h2>

| Version | Status | Worum es geht |
| --- | --- | --- |
| **v1.8** | Stabil | SQLite-Store, Freigabe-Warteschlange, `drydock.yml`, Gruppenrichtlinien, API-Schlüssel, Zwei-Faktor-Anmeldung |
| **v1.9** | Stabil | Benutzerkonten und Rollen, Statuswarnungen, Ruhezeiten, Migrationswerkzeuge für WUD und Watchtower, weitere Anbieter |
| **v1.10** | Release-Kandidat | [Image-Builds](https://github.com/CodesWhat/drydock/discussions/1460), Volume-Browser, Netzwerkgraph, GPU-Überwachung, [hostübergreifende Abhängigkeiten](https://github.com/CodesWhat/drydock/discussions/219), [Compose-Tags in Env-Dateien](https://github.com/CodesWhat/drydock/discussions/1831), [Suchfilter für Container](https://github.com/CodesWhat/drydock/discussions/1502) |
| **v1.11** | In Entwicklung | [Jeweils eine Hauptversion aktualisieren](https://github.com/CodesWhat/drydock/issues/1496), Integritätsprüfungen für Compose und Wiederherstellung nach einem Rollback. Gespeicherte Suchen, CPU- und Speicherwarnungen, getrennte Wartezeiten für Patch-, Minor- und Major-Updates |
| **v2.0+** | Geplant | Watcher für Swarm und Kubernetes, Webterminal, LDAP/AD |

Die Roadmap deckt das nächste Jahr bis Oktober 2027 ab. Alle Releases stehen in [`CHANGELOG.md`](CHANGELOG.md) und auf der [Releases-Seite](https://github.com/CodesWhat/drydock/releases).

<h2 id="contributing">Mitwirken</h2>

Fehlerberichte, Korrekturen, Dokumentation und neue Trigger-Anbieter sind willkommen. Öffnen Sie ruhig auch einen unfertigen PR. [`CONTRIBUTING.md`](CONTRIBUTING.md) beschreibt die Einrichtung und wie PRs fertiggestellt werden.

<h2 id="community-support">Community und Support</h2>

Melden Sie Fehler in den [Issues](https://github.com/CodesWhat/drydock/issues), bringen Sie Fragen und Ideen in die [Discussions](https://github.com/CodesWhat/drydock/discussions) ein oder chatten Sie auf [Discord](https://discord.gg/mWHCPJRzSx). Sicherheitsprobleme melden Sie wie in [`SECURITY.md`](SECURITY.md) beschrieben. Die Projektrichtlinien stehen in [`GOVERNANCE.md`](GOVERNANCE.md), [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) und [`SECURITY-ASSURANCE.md`](SECURITY-ASSURANCE.md).

Danke an [@RK62](https://github.com/RK62), [@flederohr](https://github.com/flederohr), [@rj10rd](https://github.com/rj10rd), [@larueli](https://github.com/larueli), [@Waler](https://github.com/Waler), [@ElVit](https://github.com/ElVit), [@begunfx](https://github.com/begunfx) und [@Ra72xx](https://github.com/Ra72xx) für das Testen der Release Candidates.

<div align="center">
  <a href="https://www.star-history.com/?repos=CodesWhat%2Fdrydock&type=timeline&legend=top-left">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&theme=dark&legend=top-left" />
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&legend=top-left" />
      <img alt="Sternverlauf von CodesWhat/drydock" src="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&legend=top-left" width="600" />
    </picture>
  </a>
</div>

<h2 id="license">Lizenz</h2>

[MIT](LICENSE). Drydock ist als Fork von WUD (What's Up Docker) entstanden, Copyright 2019 Manfred Martin, ebenfalls MIT. Die Namensnennung steht in der Datei `NOTICE`. Entwickelt von [CodesWhat](https://codeswhat.com).
