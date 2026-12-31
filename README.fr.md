<div align="center">

<p><a href="README.md">English</a> · <a href="README.es.md">Español</a> · <a href="README.pl.md">Polski</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.de.md">Deutsch</a> · <strong>Français</strong> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.tr.md">Türkçe</a></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/whale-logo-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/whale-logo.png" />
  <img src="docs/assets/whale-logo.png" alt="drydock" width="180">
</picture>

<a id="drydock"></a>
<h1>drydock</h1>

**Voyez lesquels de vos conteneurs Docker ont des mises à jour et ce qui a changé, puis appliquez-les quand vous êtes prêt.**

<p>
  <a href="https://github.com/CodesWhat/drydock/releases"><img src="https://img.shields.io/github/v/release/CodesWhat/drydock?include_prereleases&label=release" alt="Version"></a>
  <a href="https://hub.docker.com/r/codeswhat/drydock"><img src="https://img.shields.io/docker/pulls/codeswhat/drydock?logo=docker&logoColor=white&label=Docker+Hub" alt="Téléchargements Docker Hub"></a>
  <a href="https://github.com/CodesWhat/drydock/actions/workflows/ci-verify.yml"><img src="https://github.com/CodesWhat/drydock/actions/workflows/ci-verify.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://codecov.io/gh/CodesWhat/drydock"><img src="https://codecov.io/gh/CodesWhat/drydock/graph/badge.svg" alt="Couverture"></a>
  <a href="https://securityscorecards.dev/viewer/?uri=github.com/CodesWhat/drydock"><img src="https://img.shields.io/ossf-scorecard/github.com/CodesWhat/drydock?label=openssf+scorecard&style=flat" alt="OpenSSF Scorecard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/CodesWhat/drydock" alt="Licence"></a>
</p>

[Site web](https://getdrydock.com/) · [Démo en direct](https://demo.getdrydock.com) · [Documentation](https://getdrydock.com/docs) · [Journal des modifications](CHANGELOG.md) · [Discord](https://discord.gg/mWHCPJRzSx)

<img src="docs/assets/drydock-demo.gif" alt="Drydock détecte et applique une mise à jour de conteneur" width="880">

</div>

<h2 id="quick-start">Démarrage rapide</h2>

Cette configuration place un proxy de socket entre Drydock et Docker. Drydock n'obtient donc jamais le socket Docker complet.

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

Créez le hash du mot de passe avec la CLI `argon2`, puis remplacez chaque `$` qu'il contient par `$$` avant de le coller dans le fichier Compose :

```bash
echo -n "yourpassword" | argon2 $(openssl rand -base64 32) -id -m 16 -t 3 -p 4 -l 64 -e
```

Lancez `docker compose up -d`, ouvrez `http://localhost:3000` et connectez-vous en tant que `admin`.

Le [guide de démarrage rapide](https://getdrydock.com/docs/quickstart) couvre aussi `docker run`, le montage direct du socket et les reverse proxies. Des guides séparés traitent des [autres proxys de socket](https://getdrydock.com/docs/guides/socket-proxy), dont le nôtre, [sockguard](https://github.com/CodesWhat/sockguard), ainsi que de [l'OIDC et l'accès anonyme](https://getdrydock.com/docs/configuration/authentications).

> [!WARNING]
> **Vous faites une mise à niveau ?** Arrêtez d'abord Drydock et sauvegardez tout le répertoire `/store`. La v1.8 a migré le stockage vers SQLite : pour revenir à la v1.7, il vous faut cette sauvegarde. Si vous venez de la 1.5 ou d'une version antérieure, configurez l'authentification avant la mise à niveau, sinon les requêtes d'API protégées renvoient `401`. [`DEPRECATIONS.md`](DEPRECATIONS.md) liste tous les changements incompatibles.

<h2 id="features">Fonctionnalités</h2>

- **Vous prévient avant de toucher à quoi que ce soit.** Chaque mise à jour est classée major, minor, patch ou digest, et rien ne change sans votre accord.
- **Met à jour les conteneurs et les stacks Compose.** À la main, automatiquement ou via une file d'approbation, dans l'ordre des dépendances.
- **Revient en arrière.** Drydock garde une sauvegarde de l'ancienne image. Avec `dd.rollback.auto=true`, il la restaure si le contrôle de santé échoue.
- **Bloque les images dangereuses.** [Configurez un scanner](https://getdrydock.com/docs/configuration/security) et Grype ou Trivy analyse d'abord la nouvelle image. Drydock peut aussi vérifier les signatures cosign et exporter un SBOM.
- **Suit vos règles.** Filtrez les tags par regex, attendez qu'une version ait quelques jours ou limitez les mises à jour automatiques à une fenêtre de maintenance.
- **Surveille vos GPU.** Il lit l’utilisation, la mémoire, la température et la consommation depuis les exporters GPU NVIDIA et AMD, et peut vous alerter quand un GPU chauffe ou sature.
- **Couvre les hôtes distants.** Les agents remontent vers un seul tableau de bord, et [Portwing](https://github.com/CodesWhat/portwing) peut initier lui-même la connexion, sans aucun port entrant à ouvrir.
- **S'adapte à votre installation.** API REST, webhooks, métriques Prometheus, Home Assistant via MQTT, OIDC, connexion à deux facteurs et une interface en 17 langues.

<p align="center">
  <img src="docs/assets/drydock-dashboard-light.png" alt="Tableau de bord en thème clair" width="49%">
  <img src="docs/assets/drydock-dashboard-dark.png" alt="Tableau de bord en thème sombre" width="49%">
</p>

<h2 id="supported-integrations">Intégrations</h2>

**[27 registres](https://getdrydock.com/docs/configuration/registries) :** Docker Hub · GHCR · ECR · ACR · GCR · GAR · GitLab · Quay · LSCR · Harbor · Artifactory · Nexus · Gitea · Forgejo · Codeberg · MAU · TrueForge · Custom · DOCR · DHI · IBM Cloud · Oracle Cloud · Alibaba Cloud · Elastic\* · Linode\* · Scaleway\* · ProGet\*

**[28 canaux de notification](https://getdrydock.com/docs/configuration/triggers) :** Apprise · Discord · Google Chat · Gotify · HTTP · IFTTT · Kafka · Matrix · Mattermost · MQTT · MS Teams · NTFY · Pushover · Rocket.Chat · Slack · SMTP · Telegram · AMQP\* · Bark\* · NATS\* · Opsgenie\* · PagerDuty\* · Prowl\* · Signal\* · Uptime Kuma\* · WhatsApp\* · XMPP\* · Zulip\*

**[4 actions de mise à jour](https://getdrydock.com/docs/configuration/triggers) :** Docker · Docker Compose · Portainer · Command

**[2 déclencheurs CI](https://getdrydock.com/docs/configuration/triggers) :** GitHub Dispatch\* · GitLab Pipeline\*

\* À partir de la v1.9.

<h2 id="feature-comparison">Comparer ou migrer</h2>

- Comparez Drydock avec [WUD](https://getdrydock.com/compare/wud), [Watchtower](https://getdrydock.com/compare/watchtower), [Diun](https://getdrydock.com/compare/diun), [Portainer](https://getdrydock.com/compare/portainer), [Komodo](https://getdrydock.com/compare/komodo), [Arcane](https://getdrydock.com/compare/arcane), [Dockhand](https://getdrydock.com/compare/dockhand) et [d'autres](https://getdrydock.com/compare).
- **Depuis WUD :** Drydock ne lit plus les variables `WUD_*` ni les labels `wud.*`. [Convertissez-les en une seule commande](https://getdrydock.com/docs/quickstart#migrating-from-wud) avant de le démarrer.
- **Depuis Watchtower :** [prévisualisez les changements de labels sur votre fichier Compose](https://getdrydock.com/docs/guides/migrating-from-watchtower#convert-your-compose-files).

<h2 id="roadmap">Feuille de route</h2>

| Version | Statut | Au programme |
| --- | --- | --- |
| **v1.8** | Stable | Stockage SQLite, file d'approbation, `drydock.yml`, politiques de groupe, clés API, connexion à deux facteurs |
| **v1.9** | Stable | Comptes utilisateur et rôles, alertes d'état, heures calmes, outils de migration depuis WUD et Watchtower, davantage de fournisseurs |
| **v1.10** | Version candidate | [Construction d’images](https://github.com/CodesWhat/drydock/discussions/1460), navigateur de volumes, graphe réseau, surveillance des GPU, [dépendances entre hôtes](https://github.com/CodesWhat/drydock/discussions/219), [tags Compose dans les fichiers env](https://github.com/CodesWhat/drydock/discussions/1831), [filtres de recherche de conteneurs](https://github.com/CodesWhat/drydock/discussions/1502) |
| **v1.11** | En développement | [Mise à jour une version majeure à la fois](https://github.com/CodesWhat/drydock/issues/1496), vérifications de santé de Compose et récupération après un retour en arrière. Recherches enregistrées, alertes de processeur et de mémoire, délais distincts pour les correctifs et les versions mineures et majeures |
| **v2.0+** | Prévu | Watchers Swarm et Kubernetes, terminal web, LDAP/AD |

Cette feuille de route couvre l'année à venir, jusqu'en octobre 2027. Toutes les versions figurent dans [`CHANGELOG.md`](CHANGELOG.md) et sur la [page des versions](https://github.com/CodesWhat/drydock/releases).

<h2 id="contributing">Contribuer</h2>

Les rapports de bugs, les correctifs, la documentation et les nouveaux fournisseurs de déclencheurs sont les bienvenus. Ouvrez une PR même si elle n'est pas aboutie. [`CONTRIBUTING.md`](CONTRIBUTING.md) décrit l'installation et la façon dont les PR sont finalisées.

<h2 id="community-support">Communauté et support</h2>

Signalez les bugs dans les [issues](https://github.com/CodesWhat/drydock/issues), posez vos questions et proposez vos idées dans les [discussions](https://github.com/CodesWhat/drydock/discussions), ou discutez sur [Discord](https://discord.gg/mWHCPJRzSx). Signalez les problèmes de sécurité en suivant [`SECURITY.md`](SECURITY.md). Les règles du projet se trouvent dans [`GOVERNANCE.md`](GOVERNANCE.md), [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) et [`SECURITY-ASSURANCE.md`](SECURITY-ASSURANCE.md).

Merci à [@RK62](https://github.com/RK62), [@flederohr](https://github.com/flederohr), [@rj10rd](https://github.com/rj10rd), [@larueli](https://github.com/larueli), [@Waler](https://github.com/Waler), [@ElVit](https://github.com/ElVit), [@begunfx](https://github.com/begunfx) et [@Ra72xx](https://github.com/Ra72xx) d'avoir testé les versions candidates.

<div align="center">
  <a href="https://www.star-history.com/?repos=CodesWhat%2Fdrydock&type=timeline&legend=top-left">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&theme=dark&legend=top-left" />
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&legend=top-left" />
      <img alt="Historique des étoiles de CodesWhat/drydock" src="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&legend=top-left" width="600" />
    </picture>
  </a>
</div>

<h2 id="license">Licence</h2>

[MIT](LICENSE). Drydock est né d'un fork de WUD (What's Up Docker), copyright 2019 Manfred Martin, également sous licence MIT. L'attribution figure dans le fichier `NOTICE`. Créé par [CodesWhat](https://codeswhat.com).
