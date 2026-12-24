<div align="center">

<p><a href="README.md">English</a> · <a href="README.es.md">Español</a> · <a href="README.pl.md">Polski</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.de.md">Deutsch</a> · <strong>Français</strong> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.tr.md">Türkçe</a></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/whale-logo-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/whale-logo.png" />
  <img src="docs/assets/whale-logo.png" alt="drydock" width="220">
</picture>

<a id="drydock"></a>
<h1>drydock</h1>

**Observateur de mise à jour d'image de conteneur : 27 registres, 34 fournisseurs de notifications et d'actions.**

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
> **v1.9.0-rc.14 est une version de test facultative.** Arrêtez Drydock et sauvegardez tout le répertoire de stockage avant de la tester. Le premier démarrage importe les données JSON dans SQLite. Revenir à une ancienne version exige de restaurer la sauvegarde préalable ; les changements effectués uniquement dans SQLite ne sont pas repris. Voir [migration et dépréciations](DEPRECATIONS.md).

<!-- separate release and upgrade alerts -->

> [!WARNING]
> **Mise à niveau depuis 1.5.x ou une version antérieure ?** Des renforcements de sécurité supplémentaires s'appliquent sans délai de grâce. Une instance sans authentification configurée, ou avec l'accès anonyme activé mais non confirmé, échoue désormais en mode fermé lors d'une mise à niveau comme lors d'une nouvelle installation : le conteneur fonctionne, les requêtes API protégées renvoient `401`, les routes publiques de découverte et d'état d'authentification restent disponibles et `/health` renvoie `503`. L'interface SPA peut se charger, mais ne peut pas lire les données protégées. Définissez `DD_ANONYMOUS_AUTH_CONFIRM=true` ou configurez `DD_AUTH_BASIC_*`/OIDC avant la mise à niveau. Le cookie de session passe de `connect.sid` à `drydock.sid`, ce qui déconnecte une fois tous les utilisateurs. Les déclencheurs HTTP, le webhook Hass et les téléchargements d'icônes de registre utilisent désormais une résolution DNS protégée qui bloque les cibles de métadonnées cloud et link-local et ne suit jamais les redirections. Réservez `allowmetadata=true` à un déclencheur `DD_NOTIFICATION_HTTP_*` qui en a réellement besoin. Consultez **[DEPRECATIONS.md](DEPRECATIONS.md#enforced-security-changes-no-deprecation-window)** pour la procédure complète.

**Version stable : [v1.8.1](https://github.com/CodesWhat/drydock/releases/tag/v1.8.1).** Version de maintenance de la ligne 1.8 : la v1.8.0 plus des mises à jour de sécurité des dépendances, dont le correctif de `ws` pour un plantage sans authentification via `/api/portwing/ws` (GHSA-37g9-w4hg-h9qr), sans changement de code. Apporte le stockage SQLite, la configuration par `drydock.yml`, la file d’approbation, les politiques de groupe, les clés d’API à portée limitée et la connexion TOTP. Utilisez `codeswhat/drydock:1.8.1` pour fixer la version. Avant de passer de la v1.7, arrêtez Drydock, sauvegardez tout le répertoire de stockage et mettez à jour les agents classiques avec le contrôleur. L’image promue conserve l’identifiant de compilation `1.8.1-rc.1`. Si vous aviez défini `DD_EXPERIMENTAL_PORTWING=false` comme contournement sur la 1.8.0, vous pouvez le retirer après la mise à niveau. Voir le [changelog](CHANGELOG.md#181---2026-12-14).

**Version stable de maintenance précédente : [v1.7.1](https://github.com/CodesWhat/drydock/releases/tag/v1.7.1).** Corrige la recréation des conteneurs, masque les secrets des variables d’environnement et apporte des mises à jour de sécurité. Utilisez `codeswhat/drydock:1.7.1` pour fixer la version. L’image promue conserve l’identifiant de compilation `1.7.1-rc.7`. Sauvegardez le stockage et mettez à jour les agents classiques avec le contrôleur. Voir les [notes de mise à niveau stable](https://getdrydock.com/docs/v1.7/updates).

<h2 align="center">Contenu</h2>

- [Documentation](#documentation)
- [Démarrage rapide](#quick-start)
- [Captures d'écran et démo en direct](#screenshots)
- [Pourquoi Drydock](#why-drydock)
- [Caractéristiques](#features)
- [Intégrations prises en charge](#supported-integrations)
- [Comparaison des fonctionnalités](#feature-comparison)
- [Migration](#migration)
- [Feuille de route](#roadmap)
- [Historique des étoiles](#star-history)
- [Construit avec](#built-with)
- [Contribuer](#contributing)
- [Communauté et support](#community-support)
- [Écosystème CodesWhat](#codeswhat-ecosystem)

<h2 align="center" id="documentation">Documentations</h2>

| Ressource                 | Lien                                                                                                                     |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Site Web                  | [getdrydock.com](https://getdrydock.com/)                                                                |
| Démo en direct            | [demo.getdrydock.com](https://demo.getdrydock.com)                                       |
| Documents                 | [getdrydock.com/docs](https://getdrydock.com/docs)                                                       |
| Configuration             | [Configuration](https://getdrydock.com/docs/configuration)                                                               |
| Démarrage rapide          | [Démarrage rapide](https://getdrydock.com/docs/quickstart)                                                               |
| Journal des modifications | [`CHANGELOG.md`](CHANGELOG.md)                                                                                           |
| Dépréciations             | [`DEPRECATIONS.md`](DEPRECATIONS.md)                                                                                     |
| Feuille de route          | Voir la section [Roadmap](#roadmap) ci-dessous                                                                            |
| Contribuer                | [`CONTRIBUTING.md`](CONTRIBUTING.md)                                                                                     |
| Code de conduite          | [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)                                                                               |
| Gouvernance               | [`GOVERNANCE.md`](GOVERNANCE.md)                                                                                         |
| Assurance de sécurité     | [`SECURITY-ASSURANCE.md`](SECURITY-ASSURANCE.md)                                                                         |
| Politique de sécurité     | [`SECURITY.md`](SECURITY.md)                                                                                             |
| Problèmes                 | [Problèmes GitHub](https://github.com/CodesWhat/drydock/issues)                                                          |
| Discussions               | [GitHub Discussions](https://github.com/CodesWhat/drydock/discussions) — demandes de fonctionnalités et idées bienvenues |

<hr>

<h2 align="center" id="quick-start">Démarrage rapide</h2>

**Recommandé : utilisez un proxy de socket** pour restreindre les points de terminaison de l'API Docker auxquels Drydock peut accéder. Cela évite de donner au conteneur un accès complet au socket Docker.

> **Remarque :** Compose traite `$` comme une syntaxe d'interpolation de variables, donc un hash argon2id collé avec un seul `$` arrive corrompu chez Drydock. Doublez chaque `$` en `$$` lorsque vous collez le hash réel, par exemple `$$argon2id$$v=19$$m=65536,t=3,p=4$$salt$$hash`.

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
<summary>Alternative : <a href="https://github.com/CodesWhat/sockguard">sockguard</a> proxy de socket</summary>

[sockguard](https://github.com/CodesWhat/sockguard) est un filtre de socket Docker à refus par défaut du même écosystème CodesWhat, avec un préréglage conçu pour drydock :

> **Remarque :** Compose traite `$` comme une syntaxe d'interpolation de variables, donc un hash argon2id collé avec un seul `$` arrive corrompu chez Drydock. Doublez chaque `$` en `$$` lorsque vous collez le hash réel, par exemple `$$argon2id$$v=19$$m=65536,t=3,p=4$$salt$$hash`.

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

Définissez `DOCKER_SOCK_GID` avec `export DOCKER_SOCK_GID=$(stat -c '%g' /var/run/docker.sock)`, enregistrez le [préréglage `drydock.yaml`](https://github.com/CodesWhat/sockguard/blob/main/app/configs/drydock.yaml) de sockguard sous `./sockguard.yaml` et ne publiez pas le port `2375`.

</details>

<details>
<summary>Alternative : démarrage rapide avec montage direct sur prise</summary>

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

> **Avertissement :** L'accès direct au socket accorde au conteneur un contrôle total sur le démon Docker. Utilisez la configuration du proxy de socket ci-dessus pour les déploiements de production. Consultez le [Docker Socket Security guide](https://getdrydock.com/docs/configuration/watchers#docker-socket-security) pour toutes les options, y compris TLS distant et Docker sans racine.
>
> Utilisez des guillemets simples autour de la valeur du hash, comme indiqué. Les guillemets doubles laissent le shell développer `$` avant que docker ne le voie, corrompant un vrai hash argon2id.

</details>

> Générez un hachage de mot de passe (`argon2` CLI — installation via votre gestionnaire de packages) :
>
> ```bash
> echo -n "yourpassword" | argon2 $(openssl rand -base64 32) -id -m 16 -t 3 -p 4 -l 64 -e
> ```
>
> Ou avec Node.js 24.7+ (aucun package supplémentaire nécessaire) :
>
> ```bash
> node -e 'const c=require("node:crypto");const s=c.randomBytes(32);const h=c.argon2Sync("argon2id",{message:process.argv[1],nonce:s,memory:65536,passes:3,parallelism:4,tagLength:64});console.log("argon2id$65536$3$4$"+s.toString("base64")+"$"+h.toString("base64"));' "yourpassword"
> ```
>
> Drydock v1.6 accepte uniquement les hachages d'authentification de base argon2id. Les anciens hachages `{SHA}`, `$apr1$`/`$1$`, `crypt` et en texte brut sont rejetés ; régénérez-les avant la mise à niveau.
> L'authentification est **requise par défaut**. Consultez le [auth docs](https://getdrydock.com/docs/configuration/authentications) pour OIDC, accès anonyme et autres options.
> L'accès anonyme doit être explicitement confirmé avec `DD_ANONYMOUS_AUTH_CONFIRM=true` sur les installations nouvelles comme mises à niveau. Sans cette confirmation, une instance sans authentification configurée, ou avec une authentification anonyme non confirmée, démarre en mode fermé : les requêtes API protégées renvoient `401`, les routes publiques de découverte et d'état de l'authentification restent disponibles, et `/health` renvoie `503`.

L'image n'embarque aucun binaire de scanner. Avec `DD_SECURITY_SCANNER=grype`, Drydock exécute Grype, Syft et cosign dans des conteneurs workers épinglés.

Testé avec Docker Engine 24 à 29 (test de fumée du 2026-12-03 sur 1.9.0-rc.4). Sur chacun de ces moteurs, Drydock liste un conteneur surveillé, repère l'étiquette plus récente et le met à jour.

Consultez le [Guide de démarrage rapide](https://getdrydock.com/docs/quickstart) pour Docker Compose, la sécurité des sockets, le proxy inverse et les registres alternatifs.

Les changements de chaque version sont dans [`CHANGELOG.md`](CHANGELOG.md) et sur la page [GitHub Releases](https://github.com/CodesWhat/drydock/releases).

<hr>

<h2 align="center" id="screenshots">Captures d'écran et démo en direct</h2>

<p align="center">
  <img src="docs/assets/drydock-demo.gif" alt="Drydock detecting and applying a container update" width="880">
</p>

<p align="center"><em>Repérez une mise à jour, voyez exactement quels changements, appliquez-la. Sauvegarde, vérification de l'état et restauration gérées.</em></p>

<table>
<tbody><tr>
<td width="50%" align="center"><strong>Lumière</strong></td>
<td width="50%" align="center"><strong>Sombre</strong></td>
</tr>
<tr>
<td><img src="docs/assets/drydock-dashboard-light.png" alt="Dashboard Light"></td>
<td><img src="docs/assets/drydock-dashboard-dark.png" alt="Dashboard Dark"></td>
</tr>
</tbody></table>

<div align="center">

**Pourquoi regarder des captures d'écran quand vous pouvez en faire l'expérience vous-même ?**

<a href="https://demo.getdrydock.com"><img src="https://img.shields.io/badge/Try_the_Live_Demo-4f46e5?style=for-the-badge&logo=data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyNCIgaGVpZ2h0PSIyNCIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJub25lIiBzdHJva2U9IndoaXRlIiBzdHJva2Utd2lkdGg9IjIiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI+PHBvbHlnb24gcG9pbnRzPSI2IDMgMjAgMTIgNiAyMSA2IDMiLz48L3N2Zz4=&logoColor=white" alt="Try the Live Demo" height="36"></a>

Entièrement interactif : véritable interface utilisateur, données fictives, aucune installation requise. Fonctionne entièrement dans le navigateur.

</div>

<hr>

<h2 align="center" id="why-drydock">Pourquoi Drydock</h2>

Les images de conteneurs deviennent obsolètes en silence. Une image de base corrige un CVE, une application supprime une version, une balise se déplace. À moins que vous ne surveilliez chaque registre à la main, vos conteneurs en cours d'exécution prennent du retard jusqu'à ce que quelque chose se brise ou soit exploité.

La plupart des outils imposent un compromis. Les mises à jour automatiques (Ouroboros et similaires) s'exécutent et redémarrent avec peu de visibilité ou de contrôle, et ne sont désormais en grande partie pas entretenues. Les tableaux de bord (Portainer) gèrent les conteneurs mais ne sont pas conçus pour l'intelligence des mises à jour. Drydock est **surveillant d'abord** : il surveille 27 registres et vous indique exactement ce qui a changé (majeur, mineur, correctif ou résumé) avant que quoi que ce soit ne se produise, puis n'agit que lorsque vous l'autorisez. Et cela va plus loin que n’importe lequel d’entre eux. L'analyse des vulnérabilités Trivy/Grype bloque les mises à jour dangereuses, Cosign vérifie les signatures, les sauvegardes d'images préalables à la mise à jour sont automatiquement annulées en cas d'échec du contrôle de santé, les agents distribués couvrent les hôtes distants et 34 intégrations de notifications et d'actions bouclent la boucle. Le cycle de vie complet des mises à jour, avec une interface utilisateur Web et une API REST.

<hr>

<h2 align="center" id="features">Caractéristiques</h2>

| | Fonctionnalité | Descriptif |
| --- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 🔭  | **Détection sur le moniteur en premier**               | Surveille chaque conteneur en cours d'exécution et classe chaque mise à jour disponible comme majeure, mineure, correctif ou résumé avant que quoi que ce soit ne se produise. Rien ne change jusqu'à ce que vous le disiez.                                                                                                                                                                                                                                                                                                                                |
| 📦  | **27 fournisseurs de registre**                        | Docker Hub, GHCR, ECR, ACR, GCR, GAR, GitLab, Quay, Harbor, Artifactory, Nexus et 16 autres. Public et privé, cloud et auto-hébergé, avec TLS et authentification par registre.                                                                                                                                                                                                                                                                                                                                                                             |
| 🔔  | **34 déclencheurs**                                    | 28 canaux de notification (Slack, Discord, Telegram, Teams, SMTP, MQTT, ntfy, NATS, AMQP et plus) ainsi que des actions Docker, Docker Compose, Portainer et Command (plus GitHub Dispatch et GitLab Pipeline depuis la v1.9), avec des modèles par événement/fournisseur, un aperçu en direct, un filtrage de seuil et un mode batch.                                                                                                                                                                                                                                                                                                   |
| 🥊  | **Update Bouncer**                                     | L'analyse des vulnérabilités Trivy/Grype bloque les mises à jour dangereuses avant leur déploiement, avec vérification de la signature Cosign et génération SBOM (CycloneDX et SPDX).                                                                                                                                                                                                                                                                                                                                                                    |
| ↩️  | **Sauvegarde d'image et restauration automatique**     | Pré-mettez à jour les instantanés d'image avec conservation configurable, restauration automatique en cas d'échec du contrôle de santé et restauration manuelle en un clic depuis l'interface utilisateur.                                                                                                                                                                                                                                                                                                                                                                  |
| 🪝  | **Crochets de cycle de vie**                           | Commandes shell avant et après la mise à jour via des étiquettes de conteneur, avec délais d'attente par hook et contrôle d'abandon en cas d'échec.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 🗂️ | **Mises à jour Docker Compose**                        | Extrayez et recréez les services Compose via l'API Docker Engine avec des correctifs d'image préservant YAML.                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 🎛️ | **Politique par conteneur**                            | Les règles de balise Regex et le routage des déclencheurs utilisent les étiquettes `dd.*`, et les règles de maturité et de saut peuvent aussi être définies avec les étiquettes `dd.updatePolicy.*` ; la mise en pause, l'épinglage et les fenêtres de maintenance sont stockés via l'interface utilisateur/API ou la configuration de l'observateur.                                                                                                                                                                                                                                                                                                        |
| 🛰️ | **Agents distribués**                                  | Surveillez les hôtes Docker distants via SSE. Les agents Portwing 0.9.0+ utilisent Standard HTTP entrant ou le transport WebSocket Edge sortant ; Drydock 1.6.0-rc.11+ exécute côté contrôleur les vérifications natives de registre et les mises à jour Docker individuelles ou groupées par l'un ou l'autre chemin authentifié. Edge transporte aussi les journaux continus sans port entrant ; `DD_EXPERIMENTAL_PORTWING=false` reste l'arrêt d'urgence. |
| 🖥️ | **Tableau de bord Web**                                | Interface utilisateur Vue 3 avec une grille de widgets personnalisable sans dépendance, des vues de table/carte réactives, des mises à jour SSE en direct, des contrôles de cloche de notification et des détails, journaux et statistiques par conteneur.                                                                                                                                                                                                                                                                                                                  |
| 🔗  | **API REST et webhooks**                               | Points de terminaison authentifiés par jeton pour les déclencheurs de surveillance et de mise à jour CI/CD, ainsi que l'ingestion de webhooks de registre signés pour les événements push.                                                                                                                                                                                                                                                                                                                                                                                  |
| 🔐  | **Authentification OIDC**                              | Sécurisez le tableau de bord avec OpenID Connect (Authelia, Auth0, Authentik). Par défaut, tous les flux d’authentification refusent l’accès en cas d’échec (fail-closed).                                                                                                                                                                                                                                                                                                                                                               |
| 📈  | **Métriques Prometheus**                               | Point de terminaison `/metrics` intégré avec contournement d'authentification en option pour les piles de surveillance Prometheus et Grafana.                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 🌍  | **17 paramètres régionaux de l'interface utilisateur** | Système de traduction entièrement câblé avec anglais complet et 16 paramètres régionaux gérés par la communauté synchronisés via Crowdin, commutables dans Config.                                                                                                                                                                                                                                                                                                                                                                                                          |
| 🔒  | **Regex immunitaire ReDoS**                            | Chaque modèle de balise fourni par l'utilisateur est compilé via re2js (un port pur JS RE2) pour une correspondance temporelle linéaire qui ne peut pas être bloquée par un modèle de retour en arrière catastrophique.                                                                                                                                                                                                                                                                                                                                  |

<hr>

<h2 align="center" id="supported-integrations">Supported Integrations</h2>

### Registres (27)

Docker Hub · GHCR · ECR · ACR · GCR · GAR · GitLab · Quay · LSCR · Harbor · Artifactory · Nexus · Gitea · Forgejo · Codeberg · MAU · TrueForge · Personnalisé · DOCR · DHI · IBM Cloud · Oracle Cloud · Alibaba Cloud · Elastic · Linode · Scaleway · ProGet

### Actions (6)

Docker · Docker Compose · Portainer · Command

Nouveau dans la v1.9 : GitHub Dispatch · GitLab Pipeline

### Notifications (28)

Apprise · Discord · Google Chat · Gotify · HTTP · IFTTT · Kafka · Matrix · Mattermost · MQTT · MS Teams · NTFY · Pushover · Rocket.Chat · Slack · SMTP · Telegram

Nouveau dans la v1.9 : AMQP · Bark · NATS · Opsgenie · PagerDuty · Prowl · Signal · Uptime Kuma · WhatsApp · XMPP · Zulip

### Authentification

Anonyme (inscription via `DD_ANONYMOUS_AUTH_CONFIRM=true`) · Basique (nom d'utilisateur + hachage du mot de passe) · OIDC (Authelia, Auth0, Authentik). Par défaut, tous les flux d’authentification refusent l’accès en cas d’échec (fail-closed).

### Update Bouncer

L'analyse des vulnérabilités basée sur Trivy ou Grype bloque les mises à jour dangereuses avant leur déploiement. Comprend la vérification de la signature Cosign et la génération SBOM (CycloneDX et SPDX).

<hr>

<h2 align="center" id="feature-comparison">Comparaison des fonctionnalités</h2>

<details>
<summary><strong>Comment drydock se compare-t-il aux autres outils de mise à jour de conteneurs ?</strong></summary>

> ✅ = pris en charge &nbsp; ❌ = non pris en charge &nbsp; ⚠️ = partiel / limité &nbsp; ? = non confirmé

<h4 align="center">Gestionnaires de mises à jour</h4>

<table>
<thead>
<tr>
<th width="32%">Fonctionnalité</th>
<th width="17%" align="center">drydock</th>
<th width="17%" align="center">WUD</th>
<th width="17%" align="center">Diun</th>
</tr>
</thead>
<tbody>
<tr><td>Maintenance active</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Interface web / tableau de bord</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Mise à jour automatique des conteneurs</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Mises à jour Docker Compose</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Mises à jour compatibles SemVer</td><td align="center">✅</td><td align="center">✅</td><td align="center">⚠️</td></tr>
<tr><td>Surveillance des digests</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Filtrage par seuil de mise à jour (major/minor/patch/digest)</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Ordre de mise à jour tenant compte des dépendances</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Watchers Swarm / Kubernetes / Nomad</td><td align="center">❌</td><td align="center">⚠️</td><td align="center">✅</td></tr>
<tr><td>File d'attente d'approbations en attente (v1.8)</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td></tr>
<tr><td>Sauvegarde et restauration d'images</td><td align="center">✅</td><td align="center">⚠️</td><td align="center">❌</td></tr>
<tr><td>Hooks de cycle de vie (avant/après)</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Analyse des vulnérabilités</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td></tr>
<tr><td>Journal d'audit</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td></tr>
<tr><td>RBAC / rôles multi-utilisateurs</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Authentification OIDC / SSO</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Canaux de déclenchement / notification</td><td align="center">34</td><td align="center">33</td><td align="center">17</td></tr>
<tr><td>MQTT / Home Assistant</td><td align="center">✅</td><td align="center">✅</td><td align="center">⚠️</td></tr>
<tr><td>Fournisseurs de registres</td><td align="center">27</td><td align="center">25</td><td align="center">⚠️</td></tr>
<tr><td>API REST</td><td align="center">✅</td><td align="center">✅</td><td align="center">⚠️</td></tr>
<tr><td>API webhook pour CI/CD</td><td align="center">✅</td><td align="center">⚠️</td><td align="center">❌</td></tr>
<tr><td>Jetons / clés d'API à portée limitée</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Mode exécution unique (exécute puis quitte)</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Métriques Prometheus</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Agents distribués (distants)</td><td align="center">✅</td><td align="center">⚠️</td><td align="center">❌</td></tr>
<tr><td>Regroupement de conteneurs / piles</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Démarrer/arrêter/redémarrer/mettre à jour</td><td align="center">✅</td><td align="center">⚠️</td><td align="center">❌</td></tr>
<tr><td>Visionneuse de journaux de conteneur</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td></tr>
</tbody>
</table>

> WUD 9.0 à 9.5 (septembre à octobre 2026) a ajouté le RBAC avec les rôles administrateur, lecture-écriture et lecture seule, des jetons d'API personnels à portée limitée, SQLite, des watchers Swarm, Kubernetes et Nomad (observation seule, sauf Nomad), un mode exécution unique pour la CI, des hooks pre/post et de cycle de vie avec exec, un retour arrière automatique en cas d'échec du HEALTHCHECK et des webhooks de registre authentifiés. Marques partielles : le retour arrière de WUD annule une mise à jour qui échoue au HEALTHCHECK mais ne conserve aucune sauvegarde d'image, ses webhooks sont des vérifications déclenchées par push du registre et non une API de CI générale, et son bouton de mise à jour manuelle ne couvre que les mises à jour. Le mode exécution unique de WUD (`--fail-on-update`) et la commande `scan` de drydock pilotent tous deux la CI par codes de sortie ; Diun s'exécute une fois puis quitte quand aucune planification n'est définie, mais ne renvoie pas de code de sortie selon les mises à jour.

<h4 align="center">Plateformes de gestion</h4>

<table>
<thead>
<tr>
<th width="32%">Fonctionnalité</th>
<th width="17%" align="center">drydock</th>
<th width="17%" align="center">Arcane</th>
<th width="17%" align="center">Komodo</th>
<th width="17%" align="center">Dockhand</th>
</tr>
</thead>
<tbody>
<tr><td>Maintenance active</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Interface web / tableau de bord</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Mise à jour automatique des conteneurs</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Mises à jour Docker Compose</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Mises à jour compatibles SemVer</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td><td align="center">✅</td></tr>
<tr><td>Surveillance des digests</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Filtrage par seuil de mise à jour (major/minor/patch/digest)</td><td align="center">✅</td><td align="center">❌</td><td align="center">⚠️</td><td align="center">⚠️</td></tr>
<tr><td>Ordre de mise à jour tenant compte des dépendances</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">?</td></tr>
<tr><td>File d'attente d'approbations en attente (v1.8)</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td><td align="center">❌</td></tr>
<tr><td>Sauvegarde et restauration d'images</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td><td align="center">❌</td></tr>
<tr><td>Analyse des vulnérabilités</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td><td align="center">✅</td></tr>
<tr><td>Journal d'audit</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">⚠️</td></tr>
<tr><td>RBAC / rôles multi-utilisateurs</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">⚠️</td></tr>
<tr><td>Authentification OIDC / SSO</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Canaux de déclenchement / notification</td><td align="center">34</td><td align="center">11+</td><td align="center">5</td><td align="center">15+</td></tr>
<tr><td>MQTT / Home Assistant</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td><td align="center">✅</td></tr>
<tr><td>Fournisseurs de registres</td><td align="center">27</td><td align="center">⚠️</td><td align="center">⚠️</td><td align="center">⚠️</td></tr>
<tr><td>Métriques Prometheus</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td><td align="center">✅</td></tr>
<tr><td>Agents distribués (distants)</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Regroupement de conteneurs / piles</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">?</td></tr>
</tbody>
</table>

> Également comparés : Dozzle v11 ajoute la vérification des mises à jour par digest, la mise à jour automatique groupée et planifiée, l'échange sécurisé et le nettoyage, mais c'est d'abord un visionneur de logs et il n'a pas de colonne ici. La colonne de Komodo couvre l'interrogation et la mise à jour automatique par digest uniquement, Swarm, les permissions et les alerteurs.
>
> Compilé à partir de la documentation et des dépôts publics de chaque projet, le 29/08/2026. WUD, Dozzle et Komodo revérifiés le 22/10/2026.
> Les contributions sont les bienvenues si des informations sont inexactes.

</details>

<hr>

<h2 align="center" id="migration">Migration</h2>

<details>
<summary><strong>Migration depuis WUD (What's Up Docker ?)</strong></summary>

Drydock v1.6 ne charge plus les variables d'environnement `WUD_*` ou les étiquettes `wud.*` au moment de l'exécution. Réécrivez-les avant de démarrer le service mis à niveau ; l'état persistant migre toujours automatiquement. Pour réécrire la configuration en dénomination `DD_*` et `dd.*`, exécutez ceci depuis le dossier qui contient vos fichiers. La première commande prévisualise, la seconde écrit. Indiquez uniquement les fichiers que vous avez et utilisez le vrai nom de votre fichier Compose.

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
<summary><strong>Migration depuis Watchtower</strong></summary>

Drydock peut convertir les étiquettes Watchtower qui ont un équivalent Drydock. Le [guide explique comment prévisualiser les changements dans votre fichier Compose](https://getdrydock.com/docs/guides/migrating-from-watchtower#convert-your-compose-files) avec un conteneur jetable. Le rapport indique ce qui a été converti. Migrez à la main toutes les variables `WATCHTOWER_*` et les étiquettes sans équivalent dans Drydock. Le guide complet se trouve dans le [guide de migration depuis Watchtower](https://getdrydock.com/docs/guides/migrating-from-watchtower).

</details>

<hr>

<h2 align="center" id="roadmap">Feuille de route</h2>

<details>
<summary><strong>Thèmes et faits saillants de la version</strong></summary>

Cette orientation couvre au moins les douze prochains mois, jusqu'en octobre 2027.
Thèmes généraux uniquement ; consultez [CHANGELOG.md](CHANGELOG.md) pour les détails de chaque version.

| Version                                      | Thème                                                    | Faits saillants                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **v1.3.x** ✅ | Sécurité et stabilité                                    | Analyse Trivy, Update Bouncer, SBOM, 7 nouveaux registres, 4 nouveaux déclencheurs, moteur regex re2js                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **v1.4.x** ✅ | Modernisation et renforcement de l'interface utilisateur | Tailwind 4 + composants personnalisés, 6 thèmes, palette Cmd/K, OpenAPI 3.1, mises à jour YAML natives, analyse à double emplacement, renforcement OIDC                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **v1.5.0** ✅ | Observabilité & i18n                 | répartition de la taxonomie de déclenchement (`DD_ACTION_*`/`DD_NOTIFICATION_*`), visionneuse de journaux WebSocket, personnalisation du tableau de bord, surveillance des ressources, boîte d'envoi de notification + DLQ, résumé d'analyse de sécurité, 17 paramètres régionaux, relecture de l'ID du dernier événement SSE, appel sortant de l'agent Edge avec authentification Ed25519 (expérimental, `DD_EXPERIMENTAL_PORTWING=true`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **v1.5.1** ✅ | Sécurité et maintenance                                  | Correction d'authentification par extraction GCR/GAR, achèvement du registre TLS (M-2), renforcement par injection d'environnement de crochet, prise en charge de `DD_SESSION_SECRET__FILE`, suppression des informations d'identification de débogage, vérification des autorisations de fichiers secrets, correction de l'impasse de la porte de maturité, traductibilité complète de l'interface utilisateur + traductions communautaires, porte d'application automatique de la fenêtre de maintenance, affichage de la disponibilité du conteneur, version du logiciel de surfaçage de colonne Tag/Version (étiquette OCI, avec double écriture `dd.inspect.tag.path` + routage `dd.inspect.tag.version-only` opt-in), correspondance de préfixe de montage de composition opt-in, modèle `${currentReleaseNotes}` var                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **v1.5.2** ✅ | Politique et fiabilité des balises épinglées             | Rétention des politiques de maturité/saut/répétition sécurisées pour les loisirs, détection de reconstruction de résumé de balises épinglées et informations informationnelles sur la même famille, nettoyage des candidats à l'annulation, prévention des cascades d'annulation, préservation MAC explicite et comportement de saut de registre d'images locales                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **v1.6.0** ✅ | Notifications, politiques et versions Intel              | Modèles de notification par règle/par déclencheur avec aperçu en direct, préférences de cloche de notification, synchronisation des préférences entre appareils, grille de tableau de bord personnalisée sans dépendance ([#281](https://github.com/CodesWhat/drydock/issues/281)), politique de mise à jour déclarative ([#320](https://github.com/CodesWhat/drydock/issues/320)), compte à rebours de stabilisation de la maturité + visibilité immédiate des candidats + remplacement manuel ([#406](https://github.com/CodesWhat/drydock/discussions/406)), panneau d'état de mise à jour exploitable et global Mode de mise à jour `notify` / `manual` / `auto` ([#325](https://github.com/CodesWhat/drydock/discussions/325)), héritage de stratégie de balise observateur/imgset/conteneur plus courant empilé → visibilité de balise épinglée plus récente ([#498](https://github.com/CodesWhat/drydock/issues/498)), source 44px standardisée/notes de version/actions de ressources de registre dans la table, les cartes et les détails ([#295](https://github.com/CodesWhat/drydock/discussions/295)), notifications d'événements d'état de santé ([#198](https://github.com/CodesWhat/drydock/discussions/198)), Home Assistant bidirectionnel MQTT, vues de table/liste de cartes réactives, Trivy/Grype/les deux analyses via des commandes ou des backends Docker-worker épinglés, contrôles d'extraction/chauffage des ressources du scanner, SBOM dédupliqué hors tas stockage, exactitude de l'analyse longue Trivy ([#490](https://github.com/CodesWhat/drydock/issues/490)), avertissements de migration de taxonomie de déclenchement, suppressions de compatibilité v1.6, hygiène des documents/API et achèvement de la migration `/api` → `/api/v1` avec une cale de compatibilité opt-in wud-card/page d'accueil (`DD_COMPAT_WUDCARD`). |
| **v1.7.0** ✅ | Mises à jour intelligentes et UX | Ordre de mise à jour tenant compte des dépendances ([#219](https://github.com/CodesWhat/drydock/discussions/219)), politique de mise à jour par action ([#511](https://github.com/CodesWhat/drydock/discussions/511)), horloge unifiée de maturité/âge des mises à jour, liens de port cliquables, raccourcis clavier, PWA, amélioration du contraste du thème sombre (WCAG 2.2) ([#850](https://github.com/CodesWhat/drydock/issues/850), [#865](https://github.com/CodesWhat/drydock/discussions/865)), suppression de `DD_TRIGGER_*` (fin de la fenêtre de dépréciation de la v1.5.0), curl supprimé de l'image |
| **v1.8.0** ✅ | Gestion de flotte et configuration en direct | **Publiée le 2026-12-07 ; v1.8.1 (2026-12-14) est la version de maintenance avec mises à jour de sécurité des dépendances :** SQLite, file d'approbation, configuration YAML, éditeurs limités de politiques des observateurs/notifications/actions et modèles de résumés de sécurité, mises à jour parallèles et sélectives en masse ([#232](https://github.com/CodesWhat/drydock/discussions/232)), interface des dépendances, inventaire et nettoyage des images, état de flotte et actualisation de l'inventaire, regroupement par étiquette partageable, routage par groupe exact réservé aux notifications ([#1251](https://github.com/CodesWhat/drydock/pull/1251)), politiques persistantes de groupe avec restrictions d'actions, vue et éditeur de la politique effective, réglages Drydock prioritaires sur les paramètres de conteneur définis par étiquettes, connexion TOTP avec codes de récupération, fenêtres de maintenance limitées aux installations ([#946](https://github.com/CodesWhat/drydock/discussions/946)), authentification interne, clés API à portée limitée ([#469](https://github.com/CodesWhat/drydock/discussions/469)) et progression/appareils Home Assistant ([#210](https://github.com/CodesWhat/drydock/discussions/210)). **À venir :** La configuration en direct étendue exige des décisions sur la propriété des réglages . |
| **v1.9.0** | Profondeur des politiques et écosystème | **Disponible en test dans v1.9.0-rc.14 ; GA à venir :** candidats par type de mise à jour et plafonds de version en cours d'exécution, filtres d'inclusion/exclusion du watcher, acteur, filtre, export et rétention d'audit, rôles viewer, operator et admin pour l'accès Basic et anonyme, liste d'autorisation de connexion OIDC, alertes d'état des conteneurs (y compris agents et Portwing), retour arrière sans healthcheck, rejet d'une ligne mineure ou majeure entière, politique de nettoyage planifiée et par seuil, voie rapide de sécurité, résumé de version et boutons Home Assistant, triggers de reconstruction GitHub dispatch et GitLab pipeline, fournisseur de watcher par fichier, heures calmes et mises en sourdine, images construites localement surveillées par rapport à leur base upstream, étapes de mise à niveau obligatoires, RBAC avec mappage des groupes OIDC. |
| **v1.10** | En développement | Explorateur de volumes locaux pour les administrateurs, `DD_UPDATE_CROSS_HOST_ORDERING=true` |
| **v2.0+** | Extension de la plateforme et au-delà | Observateurs Swarm, terminal Web, LDAP/AD, Kubernetes (v3.x) |

**État des versions et de la mise à niveau :** v1.8.1 est la dernière version stable (GA le 14/12/2026, promue depuis v1.8.1-rc.1) ; elle correspond à la v1.8.0 plus des mises à jour de sécurité des dépendances, la v1.8.0 étant sortie le 07/12/2026 (depuis v1.8.0-rc.18). v1.7.1 est la version stable de maintenance précédente (GA le 11/11/2026, promue depuis v1.7.1-rc.7). v1.9.0-rc.14 est destinée aux tests volontaires, et la documentation 1.7 publiée est conservée séparément de la documentation 1.9 active.

**Compatibilité :** v1.7 supprime les anciennes entrées de triggers, curl et `/api/auth/methods`. v1.8 modifie l'identité des entités MQTT et l'ancienne réponse de `/auth/strategies`. `PUT /api/v1/settings` reste disponible pendant toute l'API v1 et aucune date de suppression n'est fixée ; passez à `PATCH` avant de migrer vers l'API v2. `/api/auth/status` reste prise en charge.

**Rotation Portwing :** le contrôleur Drydock prend en charge la rotation échelonnée depuis v1.8.0-rc.1. Le [guide de compatibilité publié de Portwing v1.2.0](https://github.com/CodesWhat/portwing/blob/v1.2.0/COMPATIBILITY.md#controller-assisted-rotation) indique Portwing v1.x stable, à partir de v1.0, avec Drydock v1.8.0-rc.1 ou une version ultérieure de la branche v1.8. Le stockage géré des clés et la configuration ainsi que les capacités propres à chaque mode sont requis. Un `202` côté edge signifie que la reconnexion est attendue, pas que la rotation est terminée. Pour les nouvelles inscriptions Standard, utilisez la dernière version prise en charge de Portwing v1.x indiquée dans sa [politique de sécurité](https://github.com/CodesWhat/portwing/security/policy). Le correctif d'inscription a été publié pour la première fois dans v1.0.1.

**Demandes communautaires encore ouvertes :** Les mises à jour et redémarrages de dépendances entre hôtes ([#219](https://github.com/CodesWhat/drydock/discussions/219)) sont expérimentaux dans la v1.10 (`DD_UPDATE_CROSS_HOST_ORDERING=true`). La maturité fondée sur le nombre de versions ([#558](https://github.com/CodesWhat/drydock/discussions/558)) a sa logique des familles de versions disponible en test dans v1.9.0-rc.14, avec un recours facultatif à l'ancienneté et une vérification bornée des digests pour les alias versionnés. Le comptage historique des digests des canaux non versionnés (`dd.channel.lag`) est arrivé dans v1.9.0-rc.4. L'ordre des dépendances sur un même hôte ne couvre pas les hôtes distants. La surveillance d'images construites localement par rapport à leur base upstream, avec des triggers de reconstruction, est disponible en test dans v1.9.0-rc.14 ([#897](https://github.com/CodesWhat/drydock/discussions/897)). Le digest par défaut du processus ([#657](https://github.com/CodesWhat/drydock/discussions/657)) est disponible en test dans v1.9.0-rc.14 via `DD_DEFAULTS_WATCH_DIGEST` ; chaque agent se configure séparément. Aucune date de sortie n'est promise.

Sur la branche de développement de la v1.10, l’aperçu affiche tous les services qui partagent le même tag d’image, y compris les services arrêtés. Drydock modifie le tag une seule fois dans le fichier d’environnement. Vous lancez ensuite le déploiement avec Compose ([#1831](https://github.com/CodesWhat/drydock/discussions/1831)). La liste des conteneurs propose la saisie semi-automatique et des filtres amovibles. Les champs se combinent avec ET. Les liens de filtrage existants restent valides([#1502](https://github.com/CodesWhat/drydock/discussions/1502), [#1999](https://github.com/CodesWhat/drydock/issues/1999)).

</details>

<hr>

<h2 align="center" id="star-history">Historique des étoiles</h2>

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

<h2 align="center" id="built-with">Construit avec</h2>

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

<h2 align="center" id="contributing">Contribuer</h2>

Les rapports de bugs, les correctifs, la documentation et les nouveaux fournisseurs de déclencheurs sont les bienvenus. Ouvrez une PR même si elle n'est pas terminée. [`CONTRIBUTING.md`](CONTRIBUTING.md) décrit l'installation et la façon dont les PR sont finalisées. Pour vos idées et questions, lancez une [discussion](https://github.com/CodesWhat/drydock/discussions).

<h2 align="center" id="community-support">Communauté et support</h2>

Chat en temps réel et assistance précoce : **[CodesWhat Discord](https://discord.gg/mWHCPJRzSx)**

Les bogues et les demandes de fonctionnalités concrètes vont dans **[GitHub Issues](https://github.com/CodesWhat/drydock/issues)** ; les questions ouvertes, idées et démonstrations vont dans **[GitHub Discussions](https://github.com/CodesWhat/drydock/discussions)** ; le chat en temps réel se passe sur **[CodesWhat Discord](https://discord.gg/mWHCPJRzSx)**.

### Contrôle qualité de la communauté

Merci aux utilisateurs qui ont aidé à tester les versions candidates v1.4.0 et v1.5.0 et qui ont signalé des bugs :

[@RK62](https://github.com/RK62) &middot; [@flederohr](https://github.com/flederohr) &middot; [@rj10rd](https://github.com/rj10rd) &middot; [@larueli](https://github.com/larueli) &middot; [@Waler](https://github.com/Waler) &middot; [@ElVit](https://github.com/ElVit) &middot; [@begunfx](https://github.com/begunfx) &middot; [@Ra72xx](https://github.com/Ra72xx)

<h2 align="center" id="codeswhat-ecosystem">Fait partie de l'écosystème CodesWhat</h2>

<table>
  <tbody><tr><th>Outil</th><th>Rôle</th></tr>
  <tr><td><b>drydock</b></td><td>Surveillance des mises à jour des conteneurs : interface utilisateur Web et moteur de notification</td></tr>
  <tr><td><a href="https://github.com/CodesWhat/portwing"><b>portwing</b></a></td><td>Agent Docker distant : accès sécurisé au niveau du socket à partir de Drydock ou autonome</td></tr>
  <tr><td><a href="https://github.com/CodesWhat/sockguard"><b>sockguard</b></a></td><td>Docker socket proxy - filtre de liste blanche de refus par défaut protégeant le socket</td></tr>
</tbody></table>

Ces trois outils sont conçus pour superposer : sockguard filtre le socket, portwing l'expose à distance et drydock surveille et agit sur l'état du conteneur.

Voir le [COMPATIBILITY.md de portwing](https://github.com/CodesWhat/portwing/blob/main/COMPATIBILITY.md) pour connaître la matrice de compatibilité complète des trois outils.

De petits outils tranchants, faits par un développeur et beaucoup d'agents. Plus sur [codeswhat.com](https://codeswhat.com).

---

**[Licence MIT](LICENSE)**

drydock est né comme un fork de WUD (What's Up Docker), sous licence MIT, copyright 2019 Manfred Martin. L'attribution figure dans le fichier `NOTICE` à la racine du dépôt.

<a href="https://github.com/CodesWhat">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/codeswhat-logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/codeswhat-logo-original.svg" />
    <img src="docs/assets/codeswhat-logo-original.svg" alt="CodesWhat" height="28">
  </picture>
</a>

<a href="#drydock">Retour en haut</a>

</div>
