<div align="center">

<p><a href="README.md">English</a> · <a href="README.es.md">Español</a> · <a href="README.pl.md">Polski</a> · <a href="README.zh-CN.md">简体中文</a> · <strong>Deutsch</strong> · <a href="README.fr.md">Français</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.tr.md">Türkçe</a></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/whale-logo-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/whale-logo.png" />
  <img src="docs/assets/whale-logo.png" alt="drydock" width="220">
</picture>

<a id="drydock"></a>
<h1>drydock</h1>

**Container-Image-Update-Watcher – 27 Register, 34 Benachrichtigungs- und Aktionsanbieter.**

</div>

<p align="center"><a href="https://github.com/CodesWhat/drydock/releases"><img src="https://img.shields.io/github/v/release/CodesWhat/drydock?include_prereleases&label=release" alt="Release"></a>
  <a href="https://github.com/orgs/CodesWhat/packages/container/package/drydock"><img src="https://img.shields.io/badge/platforms-amd64%20%7C%20arm64-informational?logo=linux&logoColor=white" alt="Multi-arch"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/CodesWhat/drydock" alt="License"></a>
  <br>
  <a href="https://github.com/CodesWhat/drydock/actions/workflows/ci-verify.yml"><img src="https://github.com/CodesWhat/drydock/actions/workflows/ci-verify.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://securityscorecards.dev/viewer/?uri=github.com/CodesWhat/drydock"><img src="https://img.shields.io/ossf-scorecard/github.com/CodesWhat/drydock?label=openssf+scorecard&style=flat" alt="OpenSSF Scorecard"></a>
  <a href="https://www.bestpractices.dev/projects/11915"><img src="https://www.bestpractices.dev/projects/11915/badge" alt="OpenSSF Best Practices"></a>
  <a href="https://qlty.sh/gh/CodesWhat/projects/drydock"><img src="https://qlty.sh/gh/CodesWhat/projects/drydock/maintainability.svg" alt="Maintainability"></a>
  <a href="https://dashboard.stryker-mutator.io/reports/github.com/CodesWhat/drydock/main"><img src="https://img.shields.io/endpoint?style=flat&url=https%3A%2F%2Fbadge-api.stryker-mutator.io%2Fgithub.com%2FCodesWhat%2Fdrydock%2Fmain" alt="Mutation testing"></a>
  <a href="https://codecov.io/gh/CodesWhat/drydock"><img src="https://codecov.io/gh/CodesWhat/drydock/graph/badge.svg" alt="Coverage"></a>
  <br>
  <a href="https://hub.docker.com/r/codeswhat/drydock"><img src="https://img.shields.io/docker/pulls/codeswhat/drydock?logo=docker&logoColor=white&label=Docker+Hub" alt="Docker Hub pulls"></a>
  <a href="https://github.com/CodesWhat/drydock"><img src="https://img.shields.io/github/stars/CodesWhat/drydock?style=flat" alt="Stars"></a>
  <a href="https://github.com/veggiemonk/awesome-docker#container-management"><img src="https://awesome.re/mentioned-badge.svg" alt="Mentioned in Awesome Docker"></a>
  <a href="https://crowdin.com/project/drydock"><img src="https://badges.crowdin.net/drydock/localized.svg" alt="Crowdin localization"></a>
  <a href="https://github.com/sponsors/CodesWhat"><img src="https://img.shields.io/badge/Sponsor-ea4aaa?logo=githubsponsors&logoColor=white" alt="Sponsor"></a>
</p>

<hr>

> [!WARNING]
> **v1.9.0-rc.14 ist ein freiwilliger Testbuild.** Drydock vor dem Test stoppen und das gesamte Store-Verzeichnis sichern. Beim ersten Start werden JSON-Daten in SQLite importiert. Für ein Downgrade muss die Sicherung vor dem Upgrade wiederhergestellt werden; Änderungen nur in SQLite werden nicht zurückübertragen. Siehe [Migration und veraltete Funktionen](DEPRECATIONS.md).

<!-- separate release and upgrade alerts -->

> [!WARNING]
> **Aktualisierung von 1.5.x oder älter?** Weitere Sicherheitsverschärfungen gelten ohne Übergangsfrist. Eine Instanz ohne konfigurierte Authentifizierung oder mit aktivierter, aber unbestätigter anonymer Authentifizierung schlägt beim Upgrade jetzt genauso geschlossen fehl wie eine Neuinstallation: Der Container läuft, geschützte API-Anfragen geben `401` zurück, öffentliche Routen für Authentifizierungserkennung und -status bleiben erreichbar und `/health` gibt `503` zurück. Die SPA-Shell kann weiterhin laden, aber keine geschützten Anwendungsdaten lesen. Setzen Sie vor dem Upgrade `DD_ANONYMOUS_AUTH_CONFIRM=true` oder konfigurieren Sie `DD_AUTH_BASIC_*`/OIDC. Das Sitzungscookie wird von `connect.sid` in `drydock.sid` umbenannt, wodurch alle bestehenden Benutzer einmalig abgemeldet werden. HTTP-Benachrichtigungstrigger sowie der Hass-Webhook und Registry-Icon-Abrufe lösen Hostnamen jetzt über eine geschützte DNS-Suche auf, die Cloud-Metadaten- und Link-Local-Ziele blockiert und Weiterleitungen nie folgt. Setzen Sie `allowmetadata=true` nur für einen bestimmten `DD_NOTIFICATION_HTTP_*`-Trigger, wenn dies wirklich erforderlich ist. Vollständige Migrationshinweise finden Sie in **[DEPRECATIONS.md](DEPRECATIONS.md#enforced-security-changes-no-deprecation-window)**.

**Stabile Version: [v1.8.1](https://github.com/CodesWhat/drydock/releases/tag/v1.8.1).** Wartungsupdate der 1.8-Reihe: v1.8.0 plus Sicherheitsupdates für Abhängigkeiten, darunter der `ws`-Fix für einen Absturz ohne Anmeldung über `/api/portwing/ws` (GHSA-37g9-w4hg-h9qr), ohne Codeänderungen. Bringt den SQLite-Speicher, die Konfiguration über `drydock.yml`, die Freigabe-Warteschlange, Gruppenrichtlinien, API-Schlüssel mit Geltungsbereich und TOTP-Zwei-Faktor-Anmeldung. Für eine feste Version `codeswhat/drydock:1.8.1` verwenden. Vor dem Upgrade von v1.7 Drydock stoppen, das gesamte Store-Verzeichnis sichern und klassische Agents zusammen mit dem Controller aktualisieren. Das unverändert übernommene Image behält die Build-Kennung `1.8.1-rc.1`. Wer unter 1.8.0 `DD_EXPERIMENTAL_PORTWING=false` als Workaround gesetzt hat, kann die Variable nach dem Upgrade entfernen. Siehe [Changelog](CHANGELOG.md#181---2026-12-14).

**Vorherige stabile Wartungsversion: [v1.7.1](https://github.com/CodesWhat/drydock/releases/tag/v1.7.1).** Enthält Korrekturen beim Neuerstellen von Containern, die Schwärzung geheimer Umgebungswerte und Sicherheitsupdates. Für eine feste Version `codeswhat/drydock:1.7.1` verwenden. Das unverändert übernommene Image behält die Build-Kennung `1.7.1-rc.7`. Vor dem Upgrade den Datenspeicher sichern und klassische Agents zusammen mit dem Controller aktualisieren. Siehe [Upgrade-Hinweise zur stabilen Version](https://getdrydock.com/docs/v1.7/updates).

<h2 align="center">Inhalt</h2>

- [Dokumentation](#documentation)
- [Schnellstart](#quick-start)
- [Screenshots & Live-Demo](#screenshots)
- [Warum Drydock](#why-drydock)
- [Eigenschaften](#features)
- [Unterstützte Integrationen](#supported-integrations)
- [Funktionsvergleich](#feature-comparison)
- [Migration](#migration)
- [Roadmap](#roadmap)
- [Sterngeschichte](#star-history)
- [Gebaut mit](#built-with)
- [Mitwirken](#contributing)
- [Gemeinschaft & Support](#community-support)
- [CodesWhat-Ökosystem](#codeswhat-ecosystem)

<h2 align="center" id="documentation">Dokumentation</h2>

| Ressource             | Link                                                                                                            |
| --------------------- | --------------------------------------------------------------------------------------------------------------- |
| Website               | [getdrydock.com](https://getdrydock.com/)                                                       |
| Live-Demo             | [demo.getdrydock.com](https://demo.getdrydock.com)                              |
| Dokumente             | [getdrydock.com/docs](https://getdrydock.com/docs)                                              |
| Konfiguration         | [Konfiguration](https://getdrydock.com/docs/configuration)                                                      |
| Schnellstart          | [Schnellstart](https://getdrydock.com/docs/quickstart)                                                          |
| Änderungsprotokoll    | [`CHANGELOG.md`](CHANGELOG.md)                                                                                  |
| Deprecations          | [`DEPRECATIONS.md`](DEPRECATIONS.md)                                                                            |
| Roadmap               | Siehe den Abschnitt [„Roadmap“](#roadmap) unten                                                                  |
| Mitwirken             | [`CONTRIBUTING.md`](CONTRIBUTING.md)                                                                            |
| Code of Conduct       | [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)                                                                      |
| Governance            | [`GOVERNANCE.md`](GOVERNANCE.md)                                                                                |
| Sicherheitsnachweis   | [`SECURITY-ASSURANCE.md`](SECURITY-ASSURANCE.md)                                                                |
| Sicherheitsrichtlinie | [`SECURITY.md`](SECURITY.md)                                                                                    |
| Probleme              | [GitHub Issues](https://github.com/CodesWhat/drydock/issues)                                                    |
| Diskussionen          | [GitHub Discussions](https://github.com/CodesWhat/drydock/discussions) – Funktionsanfragen und Ideen willkommen |

<hr>

<h2 align="center" id="quick-start">Schnellstart</h2>

**Empfohlen: Verwenden Sie einen Socket-Proxy**, um einzuschränken, auf welche Docker-API-Endpunkte Drydock zugreifen kann. Dadurch wird vermieden, dass der Container vollen Zugriff auf den Docker-Socket erhält.

> **Hinweis:** Compose behandelt `$` als Variableninterpolationssyntax, sodass ein argon2id-Hash mit einfachem `$` beschädigt bei Drydock ankommt. Verdoppeln Sie beim Einfügen des echten Hashes jedes `$` zu `$$`, zum Beispiel `$$argon2id$$v=19$$m=65536,t=3,p=4$$salt$$hash`.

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

<details>
<summary>Alternativ: <a href="https://github.com/CodesWhat/sockguard">sockguard</a> Socket-Proxy</summary>

[sockguard](https://github.com/CodesWhat/sockguard) ist ein standardmäßig verweigernder Docker-Socket-Filter aus demselben CodesWhat-Ökosystem mit einer für drydock erstellten Voreinstellung:

> **Hinweis:** Compose behandelt `$` als Variableninterpolationssyntax, sodass ein argon2id-Hash mit einfachem `$` beschädigt bei Drydock ankommt. Verdoppeln Sie beim Einfügen des echten Hashes jedes `$` zu `$$`, zum Beispiel `$$argon2id$$v=19$$m=65536,t=3,p=4$$salt$$hash`.

```yaml
services:
  drydock:
    image: codeswhat/drydock
    depends_on:
      - sockguard
    volumes:
      - drydock-store:/store
    environment:
      - DD_WATCHER_LOCAL_HOST=sockguard
      - DD_WATCHER_LOCAL_PORT=2375
      - DD_AUTH_BASIC_ADMIN_USER=admin
      - "DD_AUTH_BASIC_ADMIN_HASH=<paste-argon2id-hash>"
    ports:
      - 3000:3000

  sockguard:
    image: codeswhat/sockguard
    group_add:
      - "${DOCKER_SOCK_GID:?set to the GID of /var/run/docker.sock}"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
      - ./sockguard.yaml:/etc/sockguard/sockguard.yaml:ro
    environment:
      - SOCKGUARD_LISTEN_ADDRESS=:2375
      - SOCKGUARD_LISTEN_INSECURE_ALLOW_PLAIN_TCP=true
      - SOCKGUARD_LISTEN_INSECURE_ALLOW_UNAUTHENTICATED_CLIENTS=true
    restart: unless-stopped

volumes:
  drydock-store:
```

Setzen Sie `DOCKER_SOCK_GID` mit `export DOCKER_SOCK_GID=$(stat -c '%g' /var/run/docker.sock)`, speichern Sie die [`drydock.yaml`-Voreinstellung](https://github.com/CodesWhat/sockguard/blob/main/app/configs/drydock.yaml) von sockguard als `./sockguard.yaml` und veröffentlichen Sie Port `2375` nicht.

</details>

<details>
<summary>Alternative: Schnellstart mit direkter Steckdosenmontage</summary>

```bash
docker run -d \
  --name drydock \
  -p 3000:3000 \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v drydock-store:/store \
  -e DD_AUTH_BASIC_ADMIN_USER=admin \
  -e 'DD_AUTH_BASIC_ADMIN_HASH=<paste-argon2id-hash>' \
  codeswhat/drydock:latest
```

> **Warnung:** Der direkte Socket-Zugriff gewährt dem Container die volle Kontrolle über den Docker-Daemon. Verwenden Sie das oben beschriebene Socket-Proxy-Setup für Produktionsbereitstellungen. Im [Docker Socket Security Guide](https://getdrydock.com/docs/configuration/watchers#docker-socket-security) finden Sie alle Optionen, einschließlich Remote-TLS und rootless Docker.
>
> Verwenden Sie einfache Anführungszeichen um den Hash-Wert, wie gezeigt. Doppelte Anführungszeichen lassen die Shell weiterhin `$` expandieren, bevor docker es überhaupt sieht, wodurch ein echter argon2id-Hash verstümmelt wird.

</details>

> Generieren Sie einen Passwort-Hash (`argon2` CLI – Installation über Ihren Paketmanager):
>
> ```bash
> echo -n "yourpassword" | argon2 $(openssl rand -base64 32) -id -m 16 -t 3 -p 4 -l 64 -e
> ```
>
> Oder mit Node.js 24.7+ (keine zusätzlichen Pakete erforderlich):
>
> ```bash
> node -e 'const c=require("node:crypto");const s=c.randomBytes(32);const h=c.argon2Sync("argon2id",{message:process.argv[1],nonce:s,memory:65536,passes:3,parallelism:4,tagLength:64});console.log("argon2id$65536$3$4$"+s.toString("base64")+"$"+h.toString("base64"));' "yourpassword"
> ```
>
> Drydock v1.6 akzeptiert nur argon2id Basic-Authentifizierungs-Hashes. Ältere `{SHA}`-, `$apr1$`/`$1$`-, `crypt`- und Klartext-Hashes werden abgelehnt; Regenerieren Sie sie vor dem Upgrade.
> Authentifizierung ist **standardmäßig erforderlich**. Informationen zu OIDC, anonymem Zugriff und anderen Optionen finden Sie in den [auth docs](https://getdrydock.com/docs/configuration/authentications).
> Anonymer Zugriff muss bei neuen und aktualisierten Instanzen gleichermaßen ausdrücklich mit `DD_ANONYMOUS_AUTH_CONFIRM=true` bestätigt werden. Ohne diese Bestätigung startet eine Instanz ohne konfigurierte Authentifizierung oder mit unbestätigter anonymer Authentifizierung geschlossen: Geschützte API-Anfragen geben `401` zurück, öffentliche Routen für Authentifizierungserkennung und -status bleiben verfügbar und `/health` gibt `503` zurück.

Das Image enthält keine Scanner-Binärdateien. Mit `DD_SECURITY_SCANNER=grype` führt Drydock Grype, Syft und cosign in angepinnten Worker-Containern aus.

Getestet mit Docker Engine 24 bis 29 (Smoke-Lauf am 03.12.2026 gegen 1.9.0-rc.4). Auf jeder dieser Engines listet Drydock einen beobachteten Container auf, erkennt das neuere Tag und aktualisiert ihn.

Weitere Informationen zu Docker Compose, Socket-Sicherheit, Reverse-Proxy und alternativen Registrierungen finden Sie im [Quick Start Guide](https://getdrydock.com/docs/quickstart).

Versionshinweise zu jedem Release stehen in [`CHANGELOG.md`](CHANGELOG.md) und auf der Seite [GitHub Releases](https://github.com/CodesWhat/drydock/releases).

<hr>

<h2 align="center" id="screenshots">Screenshots und Live-Demo</h2>

<p align="center">
  <img src="docs/assets/drydock-demo.gif" alt="Drydock detecting and applying a container update" width="880">
</p>

<p align="center"><em>Erkennen Sie ein Update, sehen Sie genau, welche Änderungen sich ergeben, und wenden Sie es an. Sicherung, Gesundheitsprüfung und Rollback werden durchgeführt.</em></p>

<table>
<tbody><tr>
<td width="50%" align="center"><strong>Licht</strong></td>
<td width="50%" align="center"><strong>Dunkel</strong></td>
</tr>
<tr>
<td><img src="docs/assets/drydock-dashboard-light.png" alt="Dashboard Light"></td>
<td><img src="docs/assets/drydock-dashboard-dark.png" alt="Dashboard Dark"></td>
</tr>
</tbody></table>

<div align="center">

**Warum Screenshots anschauen, wenn Sie es selbst erleben können?**

<a href="https://demo.getdrydock.com"><img src="https://img.shields.io/badge/Try_the_Live_Demo-4f46e5?style=for-the-badge&logo=data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyNCIgaGVpZ2h0PSIyNCIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJub25lIiBzdHJva2U9IndoaXRlIiBzdHJva2Utd2lkdGg9IjIiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI+PHBvbHlnb24gcG9pbnRzPSI2IDMgMjAgMTIgNiAyMSA2IDMiLz48L3N2Zz4=&logoColor=white" alt="Try the Live Demo" height="36"></a>

Vollständig interaktiv – echte Benutzeroberfläche, Scheindaten, keine Installation erforderlich. Läuft vollständig im Browser.

</div>

<hr>

<h2 align="center" id="why-drydock">Warum Drydock</h2>

Containerbilder veralten stillschweigend. Ein Basisimage patcht ein CVE, eine App schneidet eine Version, ein Tag wird verschoben. Sofern Sie nicht jede Registrierung manuell überwachen, bleiben Ihre laufenden Container zurück, bis etwas kaputt geht oder ausgenutzt wird.

Die meisten Tools erzwingen einen Kompromiss. Die Auto-Updater (Ouroboros und ähnliche) ziehen und starten mit wenig Sichtbarkeit oder Kontrolle neu und werden jetzt weitgehend nicht mehr gewartet. Die Dashboards (Portainer) verwalten Container, sind jedoch nicht für Update-Intelligenz konzipiert. Drydock ist **monitor-first**: Es überwacht 27 Register und teilt Ihnen genau mit, was sich geändert hat (Major, Minor, Patch oder Digest), bevor etwas passiert, und reagiert dann nur, wenn Sie es zulassen. Und es geht weiter als alle anderen. Trivy/Grype Schwachstellenscans blockieren unsichere Updates, Cosign überprüft Signaturen, Image-Backups vor dem Update werden automatisch zurückgesetzt, wenn die Integritätsprüfung fehlschlägt, verteilte Agents decken Remote-Hosts ab und 34 Benachrichtigungs- und Aktionsintegrationen schließen den Kreis. Der vollständige Update-Lebenszyklus mit einer Web-Benutzeroberfläche und einer REST-API.

<hr>

<h2 align="center" id="features">Funktionen</h2>

| | Funktion | Beschreibung |
| --- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 🔭  | **Monitor-First-Erkennung**                    | Überwacht jeden laufenden Container und klassifiziert jedes verfügbare Update als Haupt-, Neben-, Patch- oder Digest-Update, bevor etwas passiert. Es ändert sich nichts, bis Sie es sagen.                                                                                                                                                                                                                                                                                                                                                                   |
| 📦  | **27 Registrierungsanbieter**                  | Docker Hub, GHCR, ECR, ACR, GCR, GAR, GitLab, Quay, Harbor, Artifactory, Nexus und 16 weitere. Öffentlich und privat, in der Cloud und selbst gehostet, mit TLS und Authentifizierung pro Registrierung.                                                                                                                                                                                                                                                                                                                                                     |
| 🔔  | **34 Auslöser**                                | 28 Benachrichtigungskanäle (Slack, Discord, Telegram, Teams, SMTP, MQTT, ntfy, NATS, AMQP und mehr) plus Docker-, Docker Compose-, Portainer- und Command-Aktionen (dazu GitHub Dispatch und GitLab Pipeline neu in v1.9), mit Vorlagen pro Ereignis/Anbieter, Live-Vorschau, Schwellenwertfilterung und Batch-Modus.                                                                                                                                                                                                                                                                                                                     |
| 🥊  | **Update Bouncer**                             | Der Schwachstellenscan Trivy/Grype blockiert unsichere Updates vor der Bereitstellung, mit Cosign-Signaturüberprüfung und SBOM-Generierung (CycloneDX und SPDX).                                                                                                                                                                                                                                                                                                                                                                                           |
| ↩️  | **Image-Sicherung und automatisches Rollback** | Image-Snapshots vor dem Update mit konfigurierbarer Aufbewahrung, automatischem Rollback bei fehlgeschlagener Integritätsprüfung und manuellem Rollback mit einem Klick über die Benutzeroberfläche.                                                                                                                                                                                                                                                                                                                                                                          |
| 🪝  | **Lebenszyklus-Hooks**                         | Shell-Befehle vor und nach dem Update über Container-Labels, mit Zeitüberschreitungen pro Hook und Steuerung des Abbruchs bei Fehler.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 🗂️ | **Docker Compose-Updates**                     | Ziehen Sie Compose-Dienste über die Docker Engine-API mit YAML-erhaltendem Image-Patching ab und erstellen Sie sie neu.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 🎛️ | **Richtlinie pro Container**                   | Regex-Tag-Regeln und Trigger-Routing verwenden `dd.*`-Labels, und Reife- und Skip-Regeln lassen sich auch über `dd.updatePolicy.*`-Labels setzen; Snooze, Pin und Wartungsfenster werden über die Benutzeroberfläche/API oder die Watcher-Konfiguration gespeichert.                                                                                                                                                                                                                                                                                                                                                                            |
| 🛰️ | **Verteilte Agenten**                          | Überwachen Sie Remote-Docker-Hosts über SSE. Portwing 0.9.0+-Agents arbeiten über eingehendes Standard HTTP oder ausgehenden Edge-WebSocket-Transport; Drydock 1.6.0-rc.11+ kann native Registry-Prüfungen und einzelne oder gebündelte Docker-Updates über beide authentifizierten Pfade controllerseitig ausführen. Edge überträgt außerdem fortlaufende Live-Protokolle ohne eingehenden Port; `DD_EXPERIMENTAL_PORTWING=false` bleibt die Notabschaltung. |
| 🖥️ | **Web-Dashboard**                              | Vue 3-Benutzeroberfläche mit einem anpassbaren Widget-Raster ohne Abhängigkeiten, reaktionsfähigen Tabellen-/Kartenansichten, Live-SSE-Updates, Steuerelementen für Benachrichtigungsglocken sowie Details, Protokollen und Statistiken pro Container.                                                                                                                                                                                                                                                                                                                        |
| 🔗  | **REST-API und Webhooks**                      | Token-authentifizierte Endpunkte für CI/CD-Überwachungs- und Update-Trigger sowie signierte Registrierungs-Webhook-Aufnahme für Push-Ereignisse.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 🔐  | **OIDC-Authentifizierung**                     | Sichern Sie das Dashboard mit OpenID Connect (Authelia, Auth0, Authentik). Alle Authentifizierungsabläufe verweigern bei einem Fehler standardmäßig den Zugriff (Fail-Closed).                                                                                                                                                                                                                                                                                                                                                              |
| 📈  | **Prometheus-Metriken**                        | Integrierter `/metrics`-Endpunkt mit optionaler Authentifizierungsumgehung für die Überwachungsstacks Prometheus und Grafana.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 🌍  | **17 UI-Gebietsschemas**                       | Vollständig verkabeltes Übersetzungssystem mit vollständigem Englisch und 16 von der Community gepflegten Gebietsschemas, synchronisiert über Crowdin, umschaltbar in Config.                                                                                                                                                                                                                                                                                                                                                                                                 |
| 🔒  | **ReDoS-Immune Regex**                         | Jedes vom Benutzer bereitgestellte Tag-Muster wird über re2js (einen reinen JS-RE2-Port) für einen linearen Zeitabgleich kompiliert, der nicht durch ein katastrophales Backtracking-Muster blockiert werden kann.                                                                                                                                                                                                                                                                                                                                         |

<hr>

<h2 align="center" id="supported-integrations">Unterstützte Integrationen</h2>

### Register (27)

Docker Hub · GHCR · ECR · ACR · GCR · GAR · GitLab · Quay · LSCR · Harbor · Artifactory · Nexus · Gitea · Forgejo · Codeberg · MAU · TrueForge · Custom · DOCR · DHI · IBM Cloud · Oracle Cloud · Alibaba Cloud · Elastic · Linode · Scaleway · ProGet

### Aktionen (6)

Docker · Docker Compose · Portainer · Command

Neu in v1.9: GitHub Dispatch · GitLab Pipeline

### Benachrichtigungen (28)

Apprise · Discord · Google Chat · Gotify · HTTP · IFTTT · Kafka · Matrix · Mattermost · MQTT · MS Teams · NTFY · Pushover · Rocket.Chat · Slack · SMTP · Telegram

Neu in v1.9: AMQP · Bark · NATS · Opsgenie · PagerDuty · Prowl · Signal · Uptime Kuma · WhatsApp · XMPP · Zulip

### Authentifizierung

Anonym (Opt-in über `DD_ANONYMOUS_AUTH_CONFIRM=true`) · Basic (Benutzername + Passwort-Hash) · OIDC (Authelia, Auth0, Authentik). Alle Authentifizierungsabläufe verweigern bei einem Fehler standardmäßig den Zugriff (Fail-Closed).

### Update Bouncer

Trivy- oder Grype-gestützte Schwachstellenscans blockieren unsichere Updates, bevor sie bereitgestellt werden. Beinhaltet Cosign-Signaturüberprüfung und SBOM-Generierung (CycloneDX & SPDX).

<hr>

<h2 align="center" id="feature-comparison">Funktionsvergleich</h2>

<details>
<summary><strong>Wie schneidet drydock im Vergleich zu anderen Container-Update-Tools ab?</strong></summary>

> ✅ = unterstützt &nbsp; ❌ = nicht unterstützt &nbsp; ⚠️ = teilweise / begrenzt &nbsp; ? = nicht bestätigt

<h4 align="center">Update-Manager</h4>

<table>
<thead>
<tr>
<th width="32%">Funktion</th>
<th width="17%" align="center">drydock</th>
<th width="17%" align="center">WUD</th>
<th width="17%" align="center">Diun</th>
</tr>
</thead>
<tbody>
<tr><td>Aktiv gepflegt</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Weboberfläche / Dashboard</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Automatische Container-Updates</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Docker-Compose-Updates</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>SemVer-fähige Updates</td><td align="center">✅</td><td align="center">✅</td><td align="center">⚠️</td></tr>
<tr><td>Digest-Überwachung</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Update-Schwellenfilter (Major/Minor/Patch/Digest)</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Abhängigkeitsbewusste Update-Reihenfolge</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Swarm-/Kubernetes-/Nomad-Watcher</td><td align="center">❌</td><td align="center">⚠️</td><td align="center">✅</td></tr>
<tr><td>Warteschlange für ausstehende Freigaben (v1.8)</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td></tr>
<tr><td>Image-Sicherung und Rollback</td><td align="center">✅</td><td align="center">⚠️</td><td align="center">❌</td></tr>
<tr><td>Lifecycle-Hooks (vor/nach)</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Schwachstellen-Scans</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td></tr>
<tr><td>Audit-Protokoll</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td></tr>
<tr><td>RBAC / Mehrbenutzerrollen</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>OIDC-/SSO-Authentifizierung</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Trigger-/Benachrichtigungskanäle</td><td align="center">34</td><td align="center">33</td><td align="center">17</td></tr>
<tr><td>MQTT / Home Assistant</td><td align="center">✅</td><td align="center">✅</td><td align="center">⚠️</td></tr>
<tr><td>Registry-Anbieter</td><td align="center">27</td><td align="center">25</td><td align="center">⚠️</td></tr>
<tr><td>REST-API</td><td align="center">✅</td><td align="center">✅</td><td align="center">⚠️</td></tr>
<tr><td>Webhook-API für CI/CD</td><td align="center">✅</td><td align="center">⚠️</td><td align="center">❌</td></tr>
<tr><td>Begrenzte API-Tokens / -Schlüssel</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Einmal-Modus (einmal ausführen, dann beenden)</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Prometheus-Metriken</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Verteilte Agenten (remote)</td><td align="center">✅</td><td align="center">⚠️</td><td align="center">❌</td></tr>
<tr><td>Container-Gruppierung / Stacks</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Container starten/stoppen/neustarten/aktualisieren</td><td align="center">✅</td><td align="center">⚠️</td><td align="center">❌</td></tr>
<tr><td>Container-Loganzeige</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td></tr>
</tbody>
</table>

> WUD 9.0 bis 9.5 (September bis Oktober 2026) brachte RBAC mit den Rollen Administrator, Lesen/Schreiben und Nur-Lesen, begrenzte persönliche API-Tokens, SQLite, Swarm-, Kubernetes- und Nomad-Watcher (nur beobachtend, außer Nomad), einen Einmal-Modus für CI, Pre-/Post- und Lifecycle-Hooks mit exec, automatischen Rollback bei HEALTHCHECK-Fehlern und authentifizierte Registry-Webhooks. Teilweise unterstützt: Der Rollback von WUD macht ein fehlgeschlagenes Update bei HEALTHCHECK-Fehlern rückgängig, legt aber keine Image-Sicherung an, die Webhooks sind Registry-Push-Prüfungen statt einer allgemeinen CI-API, und die Schaltfläche für manuelle Updates deckt nur Updates ab. Der Einmal-Modus von WUD (`--fail-on-update`) und der Befehl `scan` von drydock steuern CI beide über Exit-Codes; Diun läuft einmal und beendet sich, wenn kein Zeitplan gesetzt ist, liefert aber keinen updatebasierten Exit-Code.

<h4 align="center">Management-Plattformen</h4>

<table>
<thead>
<tr>
<th width="32%">Funktion</th>
<th width="17%" align="center">drydock</th>
<th width="17%" align="center">Arcane</th>
<th width="17%" align="center">Komodo</th>
<th width="17%" align="center">Dockhand</th>
</tr>
</thead>
<tbody>
<tr><td>Aktiv gepflegt</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Weboberfläche / Dashboard</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Automatische Container-Updates</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Docker-Compose-Updates</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>SemVer-fähige Updates</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td><td align="center">✅</td></tr>
<tr><td>Digest-Überwachung</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Update-Schwellenfilter (Major/Minor/Patch/Digest)</td><td align="center">✅</td><td align="center">❌</td><td align="center">⚠️</td><td align="center">⚠️</td></tr>
<tr><td>Abhängigkeitsbewusste Update-Reihenfolge</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">?</td></tr>
<tr><td>Warteschlange für ausstehende Freigaben (v1.8)</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td><td align="center">❌</td></tr>
<tr><td>Image-Sicherung und Rollback</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td><td align="center">❌</td></tr>
<tr><td>Schwachstellen-Scans</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td><td align="center">✅</td></tr>
<tr><td>Audit-Protokoll</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">⚠️</td></tr>
<tr><td>RBAC / Mehrbenutzerrollen</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">⚠️</td></tr>
<tr><td>OIDC-/SSO-Authentifizierung</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Trigger-/Benachrichtigungskanäle</td><td align="center">34</td><td align="center">11+</td><td align="center">5</td><td align="center">15+</td></tr>
<tr><td>MQTT / Home Assistant</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td><td align="center">✅</td></tr>
<tr><td>Registry-Anbieter</td><td align="center">27</td><td align="center">⚠️</td><td align="center">⚠️</td><td align="center">⚠️</td></tr>
<tr><td>Prometheus-Metriken</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td><td align="center">✅</td></tr>
<tr><td>Verteilte Agenten (remote)</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Container-Gruppierung / Stacks</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">?</td></tr>
</tbody>
</table>

> Ebenfalls verglichen: Dozzle v11 bringt Digest-Update-Prüfungen, Massen- und geplante Auto-Updates, sicheren Austausch und Aufräumen, ist aber in erster Linie ein Log-Viewer und hat hier keine Spalte. Die Komodo-Spalte deckt reines Digest-Polling und Auto-Update, Swarm, Berechtigungen und Alerter ab.
>
> Zusammengestellt aus der öffentlichen Dokumentation und den Repositories der jeweiligen Projekte, Stand 29.08.2026. WUD, Dozzle und Komodo am 22.10.2026 erneut geprüft.
> Beiträge willkommen, wenn Informationen ungenau sind.

</details>

<hr>

<h2 align="center" id="migration">Migration</h2>

<details>
<summary><strong>Migration von WUD (What's Up Docker?)</strong></summary>

Drydock v1.6 lädt zur Laufzeit keine `WUD_*`-Umgebungsvariablen oder `wud.*`-Labels mehr. Schreiben Sie sie neu, bevor Sie den aktualisierten Dienst starten. Der persistente Status wird weiterhin automatisch migriert. Um die Konfiguration in die Namen `DD_*` und `dd.*` umzuschreiben, führen Sie dies in dem Ordner aus, der Ihre Dateien enthält. Der erste Befehl zeigt eine Vorschau, der zweite schreibt. Geben Sie nur vorhandene Dateien an und verwenden Sie den tatsächlichen Namen Ihrer Compose-Datei.

```bash
docker run --rm --entrypoint node --user "$(id -u):$(id -g)" \
  --mount "type=bind,src=$PWD,dst=/migration" --workdir /migration \
  codeswhat/drydock:1.8.1 /home/node/app/dist/index.js config migrate \
  --dry-run --file .env --file compose.yaml

docker run --rm --entrypoint node --user "$(id -u):$(id -g)" \
  --mount "type=bind,src=$PWD,dst=/migration" --workdir /migration \
  codeswhat/drydock:1.8.1 /home/node/app/dist/index.js config migrate \
  --file .env --file compose.yaml
```

</details>

<details>
<summary><strong>Migration von Watchtower</strong></summary>

Drydock kann die Watchtower-Labels umwandeln, für die es ein Drydock-Gegenstück gibt. Die [Anleitung zeigt, wie Sie die Änderungen an Ihrer Compose-Datei vorab prüfen](https://getdrydock.com/docs/guides/migrating-from-watchtower#convert-your-compose-files), mit einem Einwegcontainer. Der Bericht zeigt, was umgewandelt wurde. Passen Sie alle `WATCHTOWER_*`-Variablen und alle Labels ohne Drydock-Gegenstück von Hand an. Die vollständige Anleitung finden Sie im [Watchtower-Migrationsleitfaden](https://getdrydock.com/docs/guides/migrating-from-watchtower).

</details>

<hr>

<h2 align="center" id="roadmap">Roadmap</h2>

<details>
<summary><strong>Versionsthemen und Highlights</strong></summary>

Diese Planung deckt mindestens die nächsten zwölf Monate bis Oktober 2027 ab.
Nur übergeordnete Themen; Details pro Version finden Sie in [CHANGELOG.md](CHANGELOG.md).

| Version                                      | Thema                                                        | Höhepunkte                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **v1.3.x** ✅ | Sicherheit und Stabilität                                    | Trivy-Scanning, Update Bouncer, SBOM, 7 neue Register, 4 neue Trigger, re2js-Regex-Engine                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **v1.4.x** ✅ | UI-Modernisierung und -Härtung                               | Tailwind 4 + benutzerdefinierte Komponenten, 6 Themes, Cmd/K-Palette, OpenAPI 3.1, Compose-native YAML-Updates, Dual-Slot-Scanning, OIDC-Härtung                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **v1.5.0** ✅ | Beobachtbarkeit & i18n                   | Trigger-Taxonomie-Aufteilung (`DD_ACTION_*`/`DD_NOTIFICATION_*`), WebSocket-Protokollanzeige, Dashboard-Anpassung, Ressourcenüberwachung, Benachrichtigungsausgang + DLQ, Sicherheitsscan-Digest, 17 Gebietsschemas, SSE Last-Event-ID-Wiedergabe, Edge-Agent-Dial-Out mit Ed25519-Authentifizierung (experimentell, `DD_EXPERIMENTAL_PORTWING=true`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **v1.5.1** ✅ | Sicherheit und Wartung                                       | GCR/GAR-Pull-Auth-Fix, Registry-TLS-Vervollständigung (M-2), Hook-Env-Var-Injection-Hardening, `DD_SESSION_SECRET__FILE`-Unterstützung, Debug-Dump-Anmeldeinformationsredaktion, Berechtigungsprüfung für geheime Dateien, Deadlock-Fix für Reifegradtore, vollständige UI-Übersetzbarkeit + Community-Übersetzungen, automatisches Apply-Gate für Wartungsfenster, Container-Verfügbarkeitsanzeige, Tag/Version-Spalten-Split-Surface-Softwareversion (OCI-Label, mit `dd.inspect.tag.path` Dual-Write + Opt-in `dd.inspect.tag.version-only` Routing), Opt-in Compose Mount-Präfix-Matching, `${currentReleaseNotes}` Template Var                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **v1.5.2** ✅ | Zuverlässigkeit von Richtlinien und angehefteten Tags        | Erholungssichere Aufbewahrung von Fälligkeits-/Skip-/Snooze-Richtlinien, Digest-Neuerstellungserkennung mit angehefteten Tags und informative Einblicke in die gleiche Familie, Rollback-Kandidaten-Bereinigung, Rollback-Kaskaden-Verhinderung, explizite MAC-Bewahrung und Verhalten beim Überspringen lokaler Images in der Registrierung                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **v1.6.0** ✅ | Benachrichtigungen, Richtlinien und Veröffentlichungen Intel | Benachrichtigungsvorlagen pro Regel/pro Auslöser mit Live-Vorschau, Benachrichtigungsglocken-Einstellungen, geräteübergreifender Präferenzsynchronisierung, benutzerdefiniertem Dashboard-Raster ohne Abhängigkeit ([#281](https://github.com/CodesWhat/drydock/issues/281)), deklarativer Aktualisierungsrichtlinie ([#320](https://github.com/CodesWhat/drydock/issues/320)), Reifegradstabilisierungs-Countdown + sofortiger Kandidatensichtbarkeit + manueller Überschreibung ([#406](https://github.com/CodesWhat/drydock/discussions/406)), umsetzbarem Update-Status-Panel und global `notify` / `manual` / `auto` Aktualisierungsmodus ([#325](https://github.com/CodesWhat/drydock/discussions/325)), Watcher-/imgset-/Container-Tag-Richtlinienvererbung plus gestapelte aktuelle → neuere Sichtbarkeit angehefteter Tags ([#498](https://github.com/CodesWhat/drydock/issues/498)), standardisierte 44px-Quelle/Versionshinweise/Registrierungsressourcenaktionen für Tabelle, Karten und Details ([#295](https://github.com/CodesWhat/drydock/discussions/295)), Ereignisbenachrichtigungen zum Gesundheitsstatus ([#198](https://github.com/CodesWhat/drydock/discussions/198)), bidirektionales Home Assistant MQTT, reaktionsfähige Tabellen-/Kartenlistenansichten, Trivy/Grype/Scannen über Befehl oder angeheftete Docker-Worker-Backends, Scanner-Asset-Pull/Warm-Steuerung, Off-Heap-Deduplizierung SBOM-Speicher, Trivy Long-Scan-Korrektheit ([#490](https://github.com/CodesWhat/drydock/issues/490)), Trigger-Taxonomie-Migrationswarnungen, v1.6-Kompatibilitätsentfernungen, Dokumentation/API-Hygiene und `/api` → `/api/v1`-Migrationsabschluss mit einem optionalen Wud-Card/Homepage-Kompatibilitäts-Shim (`DD_COMPAT_WUDCARD`). |
| **v1.7.0** ✅ | Intelligente Updates und UX | Abhängigkeitsbewusste Aktualisierungsreihenfolge ([#219](https://github.com/CodesWhat/drydock/discussions/219)), Aktualisierungsrichtlinie pro Aktion ([#511](https://github.com/CodesWhat/drydock/discussions/511)), einheitliche Reife-/Update-Alters-Uhr, anklickbare Port-Links, Tastaturkürzel, PWA, Kontrastüberarbeitung im Dunkelmodus (WCAG 2.2) ([#850](https://github.com/CodesWhat/drydock/issues/850), [#865](https://github.com/CodesWhat/drydock/discussions/865)), Entfernung von `DD_TRIGGER_*` (Ende des Ablauffensters von Version 1.5.0), curl aus dem Image entfernt |
| **v1.8.0** ✅ | Flottenmanagement und Live-Konfiguration | **Veröffentlicht am 2026-12-07; v1.8.1 (2026-12-14) ist das Wartungsrelease mit Sicherheitsupdates für Abhängigkeiten:** SQLite, Freigabe-Warteschlange, YAML-Konfiguration, begrenzte Editoren für Watcher-, Benachrichtigungs- und Aktionsrichtlinien sowie Sicherheitsübersichtsvorlagen, parallele und selektive Massenupdates ([#232](https://github.com/CodesWhat/drydock/discussions/232)), Abhängigkeits-UI, Image-Inventar und Bereinigung, Flottenstatus und Inventaraktualisierung, teilbare Label-Gruppierung, exaktes Gruppenrouting nur für Benachrichtigungen ([#1251](https://github.com/CodesWhat/drydock/pull/1251)), dauerhafte Gruppenrichtlinien mit einschränkenden Aktionsregeln, Ansicht und Editor der wirksamen Richtlinie, Drydock-Overrides für labelbasierte Container-Einstellungen, TOTP-Anmeldung mit Wiederherstellungscodes, Wartungsfenster nur für Installationen ([#946](https://github.com/CodesWhat/drydock/discussions/946)), eigene Authentifizierung, bereichsbezogene API-Schlüssel ([#469](https://github.com/CodesWhat/drydock/discussions/469)) und Home-Assistant-Fortschritt/Geräte ([#210](https://github.com/CodesWhat/drydock/discussions/210)). **Offen:** Erweiterte Live-Konfiguration braucht Entscheidungen zur Zuständigkeit. |
| **v1.9.0** | Richtlinientiefe und Ökosystem | **In v1.9.0-rc.14 zum Testen verfügbar; GA steht noch aus:** Kandidaten je Update-Typ und Obergrenzen für die laufende Version, Include-/Exclude-Filter für Watcher, Audit-Akteur, Filter, Export und Aufbewahrung, Rollen Viewer, Operator und Admin für Basic- und anonymen Zugriff, OIDC-Anmelde-Allowlist, Container-Statuswarnungen (auch für Agents und Portwing), Rollback ohne Healthcheck, Ablehnen einer ganzen Minor- oder Major-Linie, geplante und schwellenwertbasierte Bereinigungsrichtlinie, Security-Fast-Lane, Home-Assistant-Release-Zusammenfassung und -Schaltflächen, Rebuild-Trigger für GitHub Dispatch und GitLab Pipeline, File-Watcher-Provider, Ruhezeiten und Stummschaltungen, lokal erstellte Images, die gegen ihre Upstream-Basis überwacht werden, erforderliche Upgrade-Stopps, RBAC mit OIDC-Gruppenzuordnung. |
| **v1.10** | In Entwicklung | Volume-Browser für lokale Administratoren, `DD_UPDATE_CROSS_HOST_ORDERING=true` |
| **v2.0+** | Plattformerweiterung und darüber hinaus | Swarm-Watcher, Webterminal, LDAP/AD, Kubernetes (v3.x) |

**Release- und Upgrade-Status:** v1.8.1 ist die aktuelle stabile Version (GA am 14.12.2026, aus v1.8.1-rc.1 übernommen) und entspricht v1.8.0 plus Sicherheitsupdates für Abhängigkeiten; v1.8.0 erschien am 07.12.2026 (aus v1.8.0-rc.18). v1.7.1 ist die vorherige stabile Wartungsversion (GA am 11.11.2026, aus v1.7.1-rc.7 übernommen). v1.9.0-rc.14 ist zum freiwilligen Testen gedacht; die veröffentlichten 1.7-Docs bleiben getrennt von den aktiven 1.9-Docs erhalten.

**Kompatibilität:** v1.7 entfernt veraltete Trigger-Eingaben, curl und `/api/auth/methods`. v1.8 ändert die MQTT-Entity-Identität und die alte `/auth/strategies`-Antwort. `PUT /api/v1/settings` bleibt während der gesamten API v1 verfügbar, und ein Entfernungsdatum ist nicht festgelegt; wechsle vor dem Umstieg auf API v2 zu `PATCH`. `/api/auth/status` bleibt unterstützt.

**Portwing-Rotation:** Der Drydock-Controller unterstützt gestaffelte Rotation seit v1.8.0-rc.1. Der [veröffentlichte Kompatibilitätsleitfaden von Portwing v1.2.0](https://github.com/CodesWhat/portwing/blob/v1.2.0/COMPATIBILITY.md#controller-assisted-rotation) nennt stabile Portwing-v1.x-Versionen ab v1.0 zusammen mit Drydock v1.8.0-rc.1 oder neuer aus der v1.8-Reihe. Verwalteter Schlüsselspeicher und die modusspezifische Konfiguration sowie Fähigkeiten sind erforderlich. Edge-`202` bedeutet, dass auf die Wiederverbindung gewartet wird, nicht dass die Rotation abgeschlossen ist. Für neue Standard-Registrierungen die neueste unterstützte Portwing-v1.x-Version aus der [Sicherheitsrichtlinie](https://github.com/CodesWhat/portwing/security/policy) verwenden. Die Korrektur der Registrierung wurde erstmals mit v1.0.1 veröffentlicht.

**Offene Community-Anforderungen:** Hostübergreifende Abhängigkeitsupdates und Neustarts ([#219](https://github.com/CodesWhat/drydock/discussions/219)) sind in v1.10 experimentell (`DD_UPDATE_CROSS_HOST_ORDERING=true`). Die Versionsfamilien-Logik für die Reifeprüfung nach Veröffentlichungsanzahl ([#558](https://github.com/CodesWhat/drydock/discussions/558)) ist in v1.9.0-rc.14 zum Testen verfügbar, mit optionalem Alters-Fallback und begrenztem Digest-Nachweis für versionierte Aliase. Die historische Digest-Zählung unversionierter Kanäle (`dd.channel.lag`) ist in v1.9.0-rc.4 erschienen. Abhängigkeitsreihenfolge auf demselben Host erfüllt die Anfrage für entfernte Hosts nicht. Das Überwachen lokal erstellter Images gegen ihre Upstream-Basis samt Rebuild-Triggern ist in v1.9.0-rc.14 zum Testen verfügbar ([#897](https://github.com/CodesWhat/drydock/discussions/897)). Der prozessweite Digest-Standard ([#657](https://github.com/CodesWhat/drydock/discussions/657)) ist in v1.9.0-rc.14 zum Testen verfügbar und verwendet `DD_DEFAULTS_WATCH_DIGEST`; jeder Agent wird separat konfiguriert. Dies sind keine Zusagen für Veröffentlichungstermine.

Im Entwicklungszweig für v1.10 zeigt die Vorschau alle Dienste, die denselben Image-Tag verwenden, auch gestoppte. Drydock ändert den Tag einmal in der Umgebungsdatei. Das Deployment startest du selbst mit Compose ([#1831](https://github.com/CodesWhat/drydock/discussions/1831)). Die Containerliste bietet Autovervollständigung und einzeln entfernbare Filter. Verschiedene Felder sind mit UND verknüpft. Bestehende Filterlinks bleiben gültig([#1502](https://github.com/CodesWhat/drydock/discussions/1502), [#1999](https://github.com/CodesWhat/drydock/issues/1999)).

</details>

<hr>

<h2 align="center" id="star-history">Sterngeschichte</h2>

<div align="center">
  <a href="https://www.star-history.com/?repos=CodesWhat%2Fdrydock&type=timeline&legend=top-left">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&theme=dark&legend=top-left" />
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&legend=top-left" />
      <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&legend=top-left" />
    </picture>
  </a>
</div>

---

<div align="center">

<h2 align="center" id="built-with">Gebaut mit</h2>

[![TypeScript](https://img.shields.io/badge/TypeScript_6.0-3178C6?logo=typescript&logoColor=fff)](https://www.typescriptlang.org/)
[![Vue 3](https://img.shields.io/badge/Vue_3-42b883?logo=vuedotjs&logoColor=fff)](https://vuejs.org/)
[![Express 5](https://img.shields.io/badge/Express_5-000?logo=express&logoColor=fff)](https://expressjs.com/)
[![Vitest](https://img.shields.io/badge/Vitest_4-6E9F18?logo=vitest&logoColor=fff)](https://vitest.dev/)
[![Biome](https://img.shields.io/badge/Biome_2.6-60a5fa?logo=biome&logoColor=fff)](https://biomejs.dev/)
[![Node 24](https://img.shields.io/badge/Node_24_Alpine-339933?logo=nodedotjs&logoColor=fff)](https://nodejs.org/)
[![Anthropic](https://img.shields.io/badge/Anthropic-CC785C?style=flat&logo=anthropic&logoColor=white)](https://claude.ai/)
[![OpenAI](https://img.shields.io/badge/OpenAI-10A37F?logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSIjZmZmZmZmIiBkPSJNMjIuMjgxOSA5LjgyMTFhNS45ODQ3IDUuOTg0NyAwIDAgMC0uNTE1Ny00LjkxMDggNi4wNDYyIDYuMDQ2MiAwIDAgMC02LjUwOTgtMi45QTYuMDY1MSA2LjA2NTEgMCAwIDAgNC45ODA3IDQuMTgxOGE1Ljk4NDcgNS45ODQ3IDAgMCAwLTMuOTk3NyAyLjkgNi4wNDYyIDYuMDQ2MiAwIDAgMCAuNzQyNyA3LjA5NjYgNS45OCA1Ljk4IDAgMCAwIC41MTEgNC45MTA3IDYuMDUxIDYuMDUxIDAgMCAwIDYuNTE0NiAyLjkwMDFBNS45ODQ3IDUuOTg0NyAwIDAgMCAxMy4yNTk5IDI0YTYuMDU1NyA2LjA1NTcgMCAwIDAgNS43NzE4LTQuMjA1OCA1Ljk4OTQgNS45ODk0IDAgMCAwIDMuOTk3Ny0yLjkwMDEgNi4wNTU3IDYuMDU1NyAwIDAgMC0uNzQ3NS03LjA3Mjl6bS05LjAyMiAxMi42MDgxYTQuNDc1NSA0LjQ3NTUgMCAwIDEtMi44NzY0LTEuMDQwOGwuMTQxOS0uMDgwNCA0Ljc3ODMtMi43NTgyYS43OTQ4Ljc5NDggMCAwIDAgLjM5MjctLjY4MTN2LTYuNzM2OWwyLjAyIDEuMTY4NmEuMDcxLjA3MSAwIDAgMSAuMDM4LjA1MnY1LjU4MjZhNC41MDQgNC41MDQgMCAwIDEtNC40OTQ1IDQuNDk0NHptLTkuNjYwNy00LjEyNTRhNC40NzA4IDQuNDcwOCAwIDAgMS0uNTM0Ni0zLjAxMzdsLjE0Mi4wODUyIDQuNzgzIDIuNzU4MmEuNzcxMi43NzEyIDAgMCAwIC43ODA2IDBsNS44NDI4LTMuMzY4NXYyLjMzMjRhLjA4MDQuMDgwNCAwIDAgMS0uMDMzMi4wNjE1TDkuNzQgMTkuOTUwMmE0LjQ5OTIgNC40OTkyIDAgMCAxLTYuMTQwOC0xLjY0NjR6TTIuMzQwOCA3Ljg5NTZhNC40ODUgNC40ODUgMCAwIDEgMi4zNjU1LTEuOTcyOFYxMS42YS43NjY0Ljc2NjQgMCAwIDAgLjM4NzkuNjc2NWw1LjgxNDQgMy4zNTQzLTIuMDIwMSAxLjE2ODVhLjA3NTcuMDc1NyAwIDAgMS0uMDcxIDBsLTQuODMwMy0yLjc4NjVBNC41MDQgNC41MDQgMCAwIDEgMi4zNDA4IDcuODcyem0xNi41OTYzIDMuODU1OEwxMy4xMDM4IDguMzY0IDE1LjExOTIgNy4yYS4wNzU3LjA3NTcgMCAwIDEgLjA3MSAwbDQuODMwMyAyLjc5MTNhNC40OTQ0IDQuNDk0NCAwIDAgMS0uNjc2NSA4LjEwNDJ2LTUuNjc3MmEuNzkuNzkgMCAwIDAtLjQwNy0uNjY3em0yLjAxMDctMy4wMjMxbC0uMTQyLS4wODUyLTQuNzczNS0yLjc4MThhLjc3NTkuNzc1OSAwIDAgMC0uNzg1NCAwTDkuNDA5IDkuMjI5N1Y2Ljg5NzRhLjA2NjIuMDY2MiAwIDAgMSAuMDI4NC0uMDYxNWw0LjgzMDMtMi43ODY2YTQuNDk5MiA0LjQ5OTIgMCAwIDEgNi42ODAyIDQuNjZ6TTguMzA2NSAxMi44NjNsLTIuMDItMS4xNjM4YS4wODA0LjA4MDQgMCAwIDEtLjAzOC0uMDU2N1Y2LjA3NDJhNC40OTkyIDQuNDk5MiAwIDAgMSA3LjM3NTctMy40NTM3bC0uMTQyLjA4MDVMOC43MDQgNS40NTlhLjc5NDguNzk0OCAwIDAgMC0uMzkyNy42ODEzem0xLjA5NzYtMi4zNjU0bDIuNjAyLTEuNDk5OCAyLjYwNjkgMS40OTk4djIuOTk5NGwtMi41OTc0IDEuNDk5Ny0yLjYwNjctMS40OTk3WiIvPjwvc3ZnPg%3D%3D)](https://openai.com)

[![SemVer](https://img.shields.io/badge/semver-2.0.0-blue)](https://semver.org/)
[![Conventional Commits](https://img.shields.io/badge/commits-conventional-fe5196?logo=conventionalcommits&logoColor=fff)](https://www.conventionalcommits.org/)
[![Keep a Changelog](https://img.shields.io/badge/changelog-Keep%20a%20Changelog-E05735)](https://keepachangelog.com/)

<h2 align="center" id="contributing">Mitwirken</h2>

Fehlerberichte, Korrekturen, Dokumentation und neue Trigger-Anbieter sind willkommen. Öffnen Sie ruhig auch einen unfertigen PR. [`CONTRIBUTING.md`](CONTRIBUTING.md) beschreibt die Einrichtung und wie PRs fertiggestellt werden. Für Ideen und Fragen starten Sie eine [Diskussion](https://github.com/CodesWhat/drydock/discussions).

<h2 align="center" id="community-support">Gemeinschaft & Support</h2>

Echtzeit-Chat und frühzeitige Unterstützung: **[CodesWhat Discord](https://discord.gg/mWHCPJRzSx)**

Fehler und konkrete Funktionsanfragen gehören zu **[GitHub Issues](https://github.com/CodesWhat/drydock/issues)**; offene Fragen, Ideen und Showcases gehören zu **[GitHub Discussions](https://github.com/CodesWhat/drydock/discussions)**; Echtzeit-Chat findet im **[CodesWhat Discord](https://discord.gg/mWHCPJRzSx)** statt.

### Community-QA

Vielen Dank an die Benutzer, die beim Testen der Release-Kandidaten v1.4.0 und v1.5.0 geholfen und Fehler gemeldet haben:

[@RK62](https://github.com/RK62) &middot; [@flederohr](https://github.com/flederohr) &middot; [@rj10rd](https://github.com/rj10rd) &middot; [@larueli](https://github.com/larueli) &middot; [@Waler](https://github.com/Waler) &middot; [@ElVit](https://github.com/ElVit) &middot; [@begunfx](https://github.com/begunfx) &middot; [@Ra72xx](https://github.com/Ra72xx)

<h2 align="center" id="codeswhat-ecosystem">Teil des CodesWhat-Ökosystems</h2>

<table>
  <tbody><tr><th>Werkzeug</th><th>Rolle</th></tr>
  <tr><td><b>drydock</b></td><td>Überwachung von Containeraktualisierungen – Web-Benutzeroberfläche und Benachrichtigungs-Engine</td></tr>
  <tr><td><a href="https://github.com/CodesWhat/portwing"><b>portwing</b></a></td><td>Remote-Docker-Agent – sicherer Zugriff auf Socket-Ebene von Drydock oder Standalone</td></tr>
  <tr><td><a href="https://github.com/CodesWhat/sockguard"><b>sockguard</b></a></td><td>Docker-Socket-Proxy – Standard-Zulassungslistenfilter zum Schutz des Sockets</td></tr>
</tbody></table>

Diese drei Tools sind für die Schichtung konzipiert: sockguard filtert den Socket, portwing macht ihn remote verfügbar und drydock überwacht den Containerstatus und reagiert darauf.

Die vollständige Kompatibilitätsmatrix für alle drei Tools finden Sie in [portwings COMPATIBILITY.md](https://github.com/CodesWhat/portwing/blob/main/COMPATIBILITY.md).

Kleine, scharfe Werkzeuge von einem Entwickler und vielen Agenten. Mehr auf [codeswhat.com](https://codeswhat.com).

---

**[MIT-Lizenz](LICENSE)**

drydock ist als Fork von WUD (What's Up Docker) entstanden, MIT-lizenziert, Copyright 2019 Manfred Martin. Die Namensnennung steht in der Datei `NOTICE` im Wurzelverzeichnis des Repos.

<a href="https://github.com/CodesWhat">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/codeswhat-logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/codeswhat-logo-original.svg" />
    <img src="docs/assets/codeswhat-logo-original.svg" alt="CodesWhat" height="28">
  </picture>
</a>

<a href="#drydock">Zurück nach oben</a>

</div>
