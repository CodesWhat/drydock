<div align="center">

<p><a href="README.md">English</a> · <strong>Español</strong> · <a href="README.pl.md">Polski</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.tr.md">Türkçe</a></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/whale-logo-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/whale-logo.png" />
  <img src="docs/assets/whale-logo.png" alt="drydock" width="180">
</picture>

<a id="drydock"></a>
<h1>drydock</h1>

**Vea cuáles de sus contenedores Docker tienen actualizaciones y qué ha cambiado, y aplíquelas cuando quiera.**

<p>
  <a href="https://github.com/CodesWhat/drydock/releases"><img src="https://img.shields.io/github/v/release/CodesWhat/drydock?include_prereleases&label=release" alt="Versión"></a>
  <a href="https://hub.docker.com/r/codeswhat/drydock"><img src="https://img.shields.io/docker/pulls/codeswhat/drydock?logo=docker&logoColor=white&label=Docker+Hub" alt="Descargas de Docker Hub"></a>
  <a href="https://github.com/CodesWhat/drydock/actions/workflows/ci-verify.yml"><img src="https://github.com/CodesWhat/drydock/actions/workflows/ci-verify.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://codecov.io/gh/CodesWhat/drydock"><img src="https://codecov.io/gh/CodesWhat/drydock/graph/badge.svg" alt="Cobertura"></a>
  <a href="https://securityscorecards.dev/viewer/?uri=github.com/CodesWhat/drydock"><img src="https://img.shields.io/ossf-scorecard/github.com/CodesWhat/drydock?label=openssf+scorecard&style=flat" alt="OpenSSF Scorecard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/CodesWhat/drydock" alt="Licencia"></a>
</p>

[Sitio web](https://getdrydock.com/) · [Demo en vivo](https://demo.getdrydock.com) · [Documentación](https://getdrydock.com/docs) · [Registro de cambios](CHANGELOG.md) · [Discord](https://discord.gg/mWHCPJRzSx)

<img src="docs/assets/drydock-demo.gif" alt="Drydock detecta y aplica una actualización de contenedor" width="880">

</div>

<h2 id="quick-start">Inicio rápido</h2>

Esta configuración coloca un proxy de socket entre Drydock y Docker, así Drydock nunca recibe el socket de Docker completo.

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

Genere el hash de la contraseña con la CLI `argon2` y cambie cada `$` que contenga por `$$` antes de pegarlo en el archivo Compose:

```bash
echo -n "yourpassword" | argon2 $(openssl rand -base64 32) -id -m 16 -t 3 -p 4 -l 64 -e
```

Ejecute `docker compose up -d`, abra `http://localhost:3000` e inicie sesión como `admin`.

La [guía de inicio rápido](https://getdrydock.com/docs/quickstart) también cubre `docker run`, el montaje directo del socket y los proxies inversos. Hay guías aparte para [otros proxies de socket](https://getdrydock.com/docs/guides/socket-proxy), incluido el nuestro, [sockguard](https://github.com/CodesWhat/sockguard), y para [OIDC y el acceso anónimo](https://getdrydock.com/docs/configuration/authentications).

> [!WARNING]
> **¿Va a actualizar?** Primero detenga Drydock y haga una copia de seguridad de todo el directorio `/store`. La v1.8 pasó el almacén a SQLite, así que para volver a la v1.7 necesita esa copia. Si viene de la 1.5 o anterior, configure la autenticación antes de actualizar o las solicitudes protegidas de la API responderán `401`. [`DEPRECATIONS.md`](DEPRECATIONS.md) enumera todos los cambios incompatibles.

<h2 id="features">Características</h2>

- **Avisa antes de tocar nada.** Cada actualización se marca como major, minor, patch o digest, y nada cambia hasta que usted lo permite.
- **Actualiza contenedores y stacks de Compose.** A mano, automáticamente o mediante una cola de aprobación, en orden de dependencias.
- **Deshace actualizaciones.** Guarda una copia de la imagen anterior. Con `dd.rollback.auto=true`, la restaura si falla la comprobación de estado.
- **Bloquea imágenes inseguras.** [Configure un escáner](https://getdrydock.com/docs/configuration/security) y Grype o Trivy analizará primero la imagen nueva. También puede comprobar firmas de cosign y exportar un SBOM.
- **Sigue sus reglas.** Filtre etiquetas con regex, espere a que una versión tenga unos días o limite las actualizaciones automáticas a una ventana de mantenimiento.
- **Vigila tus GPU.** Lee el uso, la memoria, la temperatura y el consumo desde exportadores de GPU NVIDIA y AMD, y puede avisarte cuando una GPU se calienta o se llena.
- **Cubre hosts remotos.** Los agentes informan a un único panel, y [Portwing](https://github.com/CodesWhat/portwing) puede iniciar la conexión hacia fuera, sin necesidad de puertos de entrada.
- **Se adapta a su entorno.** API REST, webhooks, métricas de Prometheus, Home Assistant por MQTT, OIDC, inicio de sesión en dos pasos y una interfaz en 17 idiomas.

<p align="center">
  <img src="docs/assets/drydock-dashboard-light.png" alt="Panel con el tema claro" width="49%">
  <img src="docs/assets/drydock-dashboard-dark.png" alt="Panel con el tema oscuro" width="49%">
</p>

<h2 id="supported-integrations">Integraciones</h2>

**[27 registros](https://getdrydock.com/docs/configuration/registries):** Docker Hub · GHCR · ECR · ACR · GCR · GAR · GitLab · Quay · LSCR · Harbor · Artifactory · Nexus · Gitea · Forgejo · Codeberg · MAU · TrueForge · Custom · DOCR · DHI · IBM Cloud · Oracle Cloud · Alibaba Cloud · Elastic\* · Linode\* · Scaleway\* · ProGet\*

**[28 canales de notificación](https://getdrydock.com/docs/configuration/triggers):** Apprise · Discord · Google Chat · Gotify · HTTP · IFTTT · Kafka · Matrix · Mattermost · MQTT · MS Teams · NTFY · Pushover · Rocket.Chat · Slack · SMTP · Telegram · AMQP\* · Bark\* · NATS\* · Opsgenie\* · PagerDuty\* · Prowl\* · Signal\* · Uptime Kuma\* · WhatsApp\* · XMPP\* · Zulip\*

**[4 acciones de actualización](https://getdrydock.com/docs/configuration/triggers):** Docker · Docker Compose · Portainer · Command

**[2 disparadores de CI](https://getdrydock.com/docs/configuration/triggers):** GitHub Dispatch\* · GitLab Pipeline\*

\* A partir de la v1.9.

<h2 id="feature-comparison">Comparar o cambiar</h2>

- Vea cómo se compara Drydock con [WUD](https://getdrydock.com/compare/wud), [Watchtower](https://getdrydock.com/compare/watchtower), [Diun](https://getdrydock.com/compare/diun), [Portainer](https://getdrydock.com/compare/portainer), [Komodo](https://getdrydock.com/compare/komodo), [Arcane](https://getdrydock.com/compare/arcane), [Dockhand](https://getdrydock.com/compare/dockhand) y [otros](https://getdrydock.com/compare).
- **Desde WUD:** Drydock ya no lee las variables `WUD_*` ni las etiquetas `wud.*`. [Conviértalas con un solo comando](https://getdrydock.com/docs/quickstart#migrating-from-wud) antes de iniciarlo.
- **Desde Watchtower:** [previsualice los cambios de etiquetas sobre su archivo Compose](https://getdrydock.com/docs/guides/migrating-from-watchtower#convert-your-compose-files).

<h2 id="roadmap">Hoja de ruta</h2>

| Versión | Estado | De qué trata |
| --- | --- | --- |
| **v1.8** | Estable | Almacén SQLite, cola de aprobación, `drydock.yml`, políticas de grupo, claves de API, inicio de sesión en dos pasos |
| **v1.9** | Estable | Cuentas de usuario y roles, alertas de estado, horas de silencio, herramientas de migración desde WUD y Watchtower, más proveedores |
| **v1.10** | Versión candidata | [Creación de imágenes](https://github.com/CodesWhat/drydock/discussions/1460), explorador de volúmenes, gráfico de red, monitorización de GPU, [dependencias entre hosts](https://github.com/CodesWhat/drydock/discussions/219), [etiquetas de Compose en archivos env](https://github.com/CodesWhat/drydock/discussions/1831), [filtros de búsqueda de contenedores](https://github.com/CodesWhat/drydock/discussions/1502) |
| **v1.11** | En desarrollo | [Actualizar una versión principal a la vez](https://github.com/CodesWhat/drydock/issues/1496), comprobaciones de estado de Compose y recuperación tras una reversión. Búsquedas guardadas, alertas de CPU y memoria, plazos distintos para parches y versiones menores y mayores |
| **v2.0+** | Planificado | Watchers para Swarm y Kubernetes, terminal web, LDAP/AD |

Esta hoja de ruta cubre el próximo año, hasta octubre de 2027. Todas las versiones están en [`CHANGELOG.md`](CHANGELOG.md) y en la [página de versiones](https://github.com/CodesWhat/drydock/releases).

<h2 id="contributing">Contribuir</h2>

Se agradecen informes de errores, correcciones, documentación y nuevos proveedores de activadores. Abra un PR aunque esté a medias. [`CONTRIBUTING.md`](CONTRIBUTING.md) explica la configuración y cómo se completan los PR.

<h2 id="community-support">Comunidad y soporte</h2>

Notifique los errores en las [issues](https://github.com/CodesWhat/drydock/issues), lleve sus preguntas e ideas a las [discusiones](https://github.com/CodesWhat/drydock/discussions) o chatee en [Discord](https://discord.gg/mWHCPJRzSx). Comunique los problemas de seguridad según [`SECURITY.md`](SECURITY.md). Las políticas del proyecto están en [`GOVERNANCE.md`](GOVERNANCE.md), [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) y [`SECURITY-ASSURANCE.md`](SECURITY-ASSURANCE.md).

Gracias a [@RK62](https://github.com/RK62), [@flederohr](https://github.com/flederohr), [@rj10rd](https://github.com/rj10rd), [@larueli](https://github.com/larueli), [@Waler](https://github.com/Waler), [@ElVit](https://github.com/ElVit), [@begunfx](https://github.com/begunfx) y [@Ra72xx](https://github.com/Ra72xx) por probar las versiones candidatas.

<div align="center">
  <a href="https://www.star-history.com/?repos=CodesWhat%2Fdrydock&type=timeline&legend=top-left">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&theme=dark&legend=top-left" />
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&legend=top-left" />
      <img alt="Historial de estrellas de CodesWhat/drydock" src="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&legend=top-left" width="600" />
    </picture>
  </a>
</div>

<h2 id="license">Licencia</h2>

[MIT](LICENSE). Drydock empezó como un fork de WUD (What's Up Docker), copyright 2019 Manfred Martin, también MIT. La atribución está en el archivo `NOTICE`. Creado por [CodesWhat](https://codeswhat.com).
