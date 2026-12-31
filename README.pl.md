<div align="center">

<p><a href="README.md">English</a> · <a href="README.es.md">Español</a> · <strong>Polski</strong> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.tr.md">Türkçe</a></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/whale-logo-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/whale-logo.png" />
  <img src="docs/assets/whale-logo.png" alt="drydock" width="180">
</picture>

<a id="drydock"></a>
<h1>drydock</h1>

**Sprawdź, które kontenery Dockera mają aktualizacje i co się zmieniło, a potem zainstaluj je, gdy będziesz gotów.**

<p>
  <a href="https://github.com/CodesWhat/drydock/releases"><img src="https://img.shields.io/github/v/release/CodesWhat/drydock?include_prereleases&label=release" alt="Wydanie"></a>
  <a href="https://hub.docker.com/r/codeswhat/drydock"><img src="https://img.shields.io/docker/pulls/codeswhat/drydock?logo=docker&logoColor=white&label=Docker+Hub" alt="Pobrania z Docker Hub"></a>
  <a href="https://github.com/CodesWhat/drydock/actions/workflows/ci-verify.yml"><img src="https://github.com/CodesWhat/drydock/actions/workflows/ci-verify.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://codecov.io/gh/CodesWhat/drydock"><img src="https://codecov.io/gh/CodesWhat/drydock/graph/badge.svg" alt="Pokrycie testami"></a>
  <a href="https://securityscorecards.dev/viewer/?uri=github.com/CodesWhat/drydock"><img src="https://img.shields.io/ossf-scorecard/github.com/CodesWhat/drydock?label=openssf+scorecard&style=flat" alt="OpenSSF Scorecard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/CodesWhat/drydock" alt="Licencja"></a>
</p>

[Strona](https://getdrydock.com/) · [Demo na żywo](https://demo.getdrydock.com) · [Dokumentacja](https://getdrydock.com/docs) · [Lista zmian](CHANGELOG.md) · [Discord](https://discord.gg/mWHCPJRzSx)

<img src="docs/assets/drydock-demo.gif" alt="Drydock wykrywa i instaluje aktualizację kontenera" width="880">

</div>

<h2 id="quick-start">Szybki start</h2>

W tej konfiguracji między Drydockiem a Dockerem stoi proxy gniazda, więc Drydock nigdy nie dostaje pełnego dostępu do gniazda Dockera.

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

Wygeneruj hash hasła narzędziem `argon2`, a przed wklejeniem go do pliku Compose zamień każdy znak `$` na `$$`:

```bash
echo -n "yourpassword" | argon2 $(openssl rand -base64 32) -id -m 16 -t 3 -p 4 -l 64 -e
```

Uruchom `docker compose up -d`, otwórz `http://localhost:3000` i zaloguj się jako `admin`.

[Przewodnik szybkiego startu](https://getdrydock.com/docs/quickstart) opisuje też `docker run`, bezpośrednie montowanie gniazda i reverse proxy. Osobne przewodniki dotyczą [innych proxy gniazda](https://getdrydock.com/docs/guides/socket-proxy), w tym naszego [sockguard](https://github.com/CodesWhat/sockguard), oraz [OIDC i dostępu anonimowego](https://getdrydock.com/docs/configuration/authentications).

> [!WARNING]
> **Aktualizujesz?** Najpierw zatrzymaj Drydocka i zrób kopię zapasową całego katalogu `/store`. W v1.8 magazyn danych przeniesiono do SQLite, więc do powrotu na v1.7 potrzebna jest ta kopia. Przy przejściu z wersji 1.5 lub starszej skonfiguruj uwierzytelnianie przed aktualizacją, inaczej chronione żądania API zwrócą `401`. [`DEPRECATIONS.md`](DEPRECATIONS.md) zawiera wszystkie zmiany niezgodne wstecz.

<h2 id="features">Funkcje</h2>

- **Informuje, zanim czegokolwiek dotknie.** Każda aktualizacja jest oznaczona jako major, minor, patch lub digest i nic się nie zmienia, dopóki na to nie pozwolisz.
- **Aktualizuje kontenery i stosy Compose.** Ręcznie, automatycznie lub przez kolejkę zatwierdzania, w kolejności zależności.
- **Wycofuje zmiany.** Zachowuje kopię starego obrazu. Z `dd.rollback.auto=true` przywraca ją, gdy kontrola stanu się nie powiedzie.
- **Blokuje niebezpieczne obrazy.** [Skonfiguruj skaner](https://getdrydock.com/docs/configuration/security), a Grype lub Trivy najpierw przeskanuje nowy obraz. Drydock może też sprawdzać podpisy cosign i eksportować SBOM.
- **Działa według Twoich reguł.** Filtruj tagi wyrażeniami regularnymi, odczekaj, aż wydanie będzie miało kilka dni, albo ogranicz automatyczne aktualizacje do okna serwisowego.
- **Pilnuje twoich GPU.** Odczytuje użycie, pamięć, temperaturę i pobór mocy z eksporterów GPU NVIDIA i AMD i może cię ostrzec, gdy GPU się przegrzewa lub jest zapełnione.
- **Obsługuje zdalne hosty.** Agenci raportują do jednego panelu, a [Portwing](https://github.com/CodesWhat/portwing) może sam nawiązać połączenie, więc nie trzeba otwierać portu przychodzącego.
- **Pasuje do Twojego środowiska.** REST API, webhooki, metryki Prometheus, Home Assistant przez MQTT, OIDC, logowanie dwuskładnikowe i interfejs w 17 językach.

<p align="center">
  <img src="docs/assets/drydock-dashboard-light.png" alt="Panel w jasnym motywie" width="49%">
  <img src="docs/assets/drydock-dashboard-dark.png" alt="Panel w ciemnym motywie" width="49%">
</p>

<h2 id="supported-integrations">Integracje</h2>

**[27 rejestrów](https://getdrydock.com/docs/configuration/registries):** Docker Hub · GHCR · ECR · ACR · GCR · GAR · GitLab · Quay · LSCR · Harbor · Artifactory · Nexus · Gitea · Forgejo · Codeberg · MAU · TrueForge · Custom · DOCR · DHI · IBM Cloud · Oracle Cloud · Alibaba Cloud · Elastic\* · Linode\* · Scaleway\* · ProGet\*

**[28 kanałów powiadomień](https://getdrydock.com/docs/configuration/triggers):** Apprise · Discord · Google Chat · Gotify · HTTP · IFTTT · Kafka · Matrix · Mattermost · MQTT · MS Teams · NTFY · Pushover · Rocket.Chat · Slack · SMTP · Telegram · AMQP\* · Bark\* · NATS\* · Opsgenie\* · PagerDuty\* · Prowl\* · Signal\* · Uptime Kuma\* · WhatsApp\* · XMPP\* · Zulip\*

**[4 akcje aktualizacji](https://getdrydock.com/docs/configuration/triggers):** Docker · Docker Compose · Portainer · Command

**[2 wyzwalacze CI](https://getdrydock.com/docs/configuration/triggers):** GitHub Dispatch\* · GitLab Pipeline\*

\* Od v1.9.

<h2 id="feature-comparison">Porównanie i przesiadka</h2>

- Zobacz, jak Drydock wypada w porównaniu z [WUD](https://getdrydock.com/compare/wud), [Watchtower](https://getdrydock.com/compare/watchtower), [Diun](https://getdrydock.com/compare/diun), [Portainer](https://getdrydock.com/compare/portainer), [Komodo](https://getdrydock.com/compare/komodo), [Arcane](https://getdrydock.com/compare/arcane), [Dockhand](https://getdrydock.com/compare/dockhand) i [innymi](https://getdrydock.com/compare).
- **Z WUD:** Drydock nie odczytuje już zmiennych `WUD_*` ani etykiet `wud.*`. Przed uruchomieniem [przekonwertuj je jednym poleceniem](https://getdrydock.com/docs/quickstart#migrating-from-wud).
- **Z Watchtower:** [wyświetl podgląd zmian etykiet w swoim pliku Compose](https://getdrydock.com/docs/guides/migrating-from-watchtower#convert-your-compose-files).

<h2 id="roadmap">Plan rozwoju</h2>

| Wersja | Status | Zakres |
| --- | --- | --- |
| **v1.8** | Stabilna | Magazyn danych SQLite, kolejka zatwierdzania, `drydock.yml`, polityki grup, klucze API, logowanie dwuskładnikowe |
| **v1.9** | Stabilna | Konta użytkowników i role, alerty o stanie, godziny ciszy, narzędzia migracji z WUD i Watchtower, więcej dostawców |
| **v1.10** | Wersja kandydująca | [Budowanie obrazów](https://github.com/CodesWhat/drydock/discussions/1460), przeglądarka woluminów, graf sieci, monitorowanie GPU, [zależności między hostami](https://github.com/CodesWhat/drydock/discussions/219), [tagi Compose w plikach env](https://github.com/CodesWhat/drydock/discussions/1831), [filtry wyszukiwania kontenerów](https://github.com/CodesWhat/drydock/discussions/1502) |
| **v1.11** | W trakcie prac | [Aktualizacje o jedną wersję główną na raz](https://github.com/CodesWhat/drydock/issues/1496), kontrole stanu usług Compose i odzyskiwanie po wycofaniu aktualizacji. Zapisane wyszukiwania, alerty procesora i pamięci, osobne opóźnienia dla poprawek oraz wersji pobocznych i głównych |
| **v2.0+** | Planowane | Watchery Swarm i Kubernetes, terminal webowy, LDAP/AD |

Plan obejmuje najbliższy rok, do października 2027. Wszystkie wydania znajdziesz w [`CHANGELOG.md`](CHANGELOG.md) i na [stronie wydań](https://github.com/CodesWhat/drydock/releases).

<h2 id="contributing">Współtworzenie</h2>

Zgłoszenia błędów, poprawki, dokumentacja i nowi dostawcy wyzwalaczy są mile widziani. Otwórz PR, nawet jeśli jest niedopracowany. [`CONTRIBUTING.md`](CONTRIBUTING.md) opisuje konfigurację środowiska i sposób finalizowania PR-ów.

<h2 id="community-support">Społeczność i wsparcie</h2>

Błędy zgłaszaj w [issues](https://github.com/CodesWhat/drydock/issues), pytania i pomysły przynoś do [dyskusji](https://github.com/CodesWhat/drydock/discussions) albo porozmawiaj na [Discordzie](https://discord.gg/mWHCPJRzSx). Problemy z bezpieczeństwem zgłaszaj zgodnie z [`SECURITY.md`](SECURITY.md). Zasady projektu opisują [`GOVERNANCE.md`](GOVERNANCE.md), [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) i [`SECURITY-ASSURANCE.md`](SECURITY-ASSURANCE.md).

Dziękujemy [@RK62](https://github.com/RK62), [@flederohr](https://github.com/flederohr), [@rj10rd](https://github.com/rj10rd), [@larueli](https://github.com/larueli), [@Waler](https://github.com/Waler), [@ElVit](https://github.com/ElVit), [@begunfx](https://github.com/begunfx) i [@Ra72xx](https://github.com/Ra72xx) za testowanie kandydatów do wydania.

<div align="center">
  <a href="https://www.star-history.com/?repos=CodesWhat%2Fdrydock&type=timeline&legend=top-left">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&theme=dark&legend=top-left" />
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&legend=top-left" />
      <img alt="Historia gwiazdek CodesWhat/drydock" src="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&legend=top-left" width="600" />
    </picture>
  </a>
</div>

<h2 id="license">Licencja</h2>

[MIT](LICENSE). Drydock powstał jako fork WUD (What's Up Docker), copyright 2019 Manfred Martin, również na licencji MIT. Informacja o autorstwie jest w pliku `NOTICE`. Tworzy go [CodesWhat](https://codeswhat.com).
