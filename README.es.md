<div align="center">

<p><a href="README.md">English</a> · <strong>Español</strong> · <a href="README.pl.md">Polski</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.tr.md">Türkçe</a></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/whale-logo-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/whale-logo.png" />
  <img src="docs/assets/whale-logo.png" alt="drydock" width="220">
</picture>

<a id="drydock"></a>
<h1>drydock</h1>

**Observador de actualizaciones de imágenes de contenedores: 27 registros, 34 proveedores de notificaciones y acciones.**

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
> **v1.9.0-rc.14 es una compilación de prueba opcional.** Detén Drydock y guarda una copia de todo el directorio de datos antes de probarla. El primer inicio importa los datos JSON a SQLite. Volver a una versión anterior exige restaurar la copia previa; los cambios realizados solo en SQLite no se transfieren. Consulta [migración y funciones obsoletas](DEPRECATIONS.md).

<!-- separate release and upgrade alerts -->

> [!WARNING]
> **¿Actualizando desde 1.5.x o anterior?** Se aplican más refuerzos de seguridad sin período de gracia. Una instancia sin autenticación configurada, o con autenticación anónima habilitada pero no confirmada, ahora se cierra de forma segura al actualizar, igual que una instalación nueva: el contenedor sigue ejecutándose; las solicitudes protegidas de la API devuelven `401`; las rutas públicas de descubrimiento y estado de autenticación siguen disponibles; y `/health` devuelve `503`. La interfaz SPA puede cargar, pero no puede leer datos protegidos. Configure `DD_ANONYMOUS_AUTH_CONFIRM=true` o `DD_AUTH_BASIC_*`/OIDC antes de actualizar. La cookie de sesión cambia de `connect.sid` a `drydock.sid`, cerrando una vez todas las sesiones existentes. Los activadores HTTP, el webhook de Hass y las descargas de iconos de registros ahora resuelven nombres mediante una consulta DNS protegida que bloquea destinos de metadatos de nube y link-local, y nunca sigue redirecciones. Use `allowmetadata=true` solo en un activador `DD_NOTIFICATION_HTTP_*` que realmente lo necesite. Consulte **[DEPRECATIONS.md](DEPRECATIONS.md#enforced-security-changes-no-deprecation-window)** para ver la guía completa.

**Versión estable: [v1.8.1](https://github.com/CodesWhat/drydock/releases/tag/v1.8.1).** Versión de mantenimiento de la línea 1.8: v1.8.0 más actualizaciones de seguridad de dependencias, entre ellas la corrección de `ws` para una caída sin autenticación a través de `/api/portwing/ws` (GHSA-37g9-w4hg-h9qr), sin cambios de código. Incluye el almacenamiento SQLite, la configuración con `drydock.yml`, la cola de aprobación, las políticas de grupo, las claves de API con alcance y el inicio de sesión con TOTP. Usa `codeswhat/drydock:1.8.1` para fijar la versión. Antes de actualizar desde v1.7, detén Drydock, haz una copia de todo el directorio de datos y actualiza los agentes tradicionales junto con el controlador. La imagen promovida conserva la identidad de compilación `1.8.1-rc.1`. Consulta el [changelog](CHANGELOG.md#181---2026-12-14).

Para producción, usa la última versión estable publicada en GitHub cuya imagen esté disponible en tu registro. En v1.8.0, mantén `DD_EXPERIMENTAL_PORTWING=false` hasta actualizar a v1.8.1 o posterior. Si usaste este ajuste como solución temporal, quítalo después de actualizar y vuelve a crear el controlador para que los agentes Edge puedan conectarse.

**Versión estable de mantenimiento anterior: [v1.7.1](https://github.com/CodesWhat/drydock/releases/tag/v1.7.1).** Incluye correcciones al recrear contenedores, ocultación de secretos del entorno y actualizaciones de seguridad. Usa `codeswhat/drydock:1.7.1` para fijar la versión. La imagen promovida conserva la identidad de compilación `1.7.1-rc.7`. Haz una copia de seguridad del almacenamiento y actualiza los agentes tradicionales junto con el controlador. Consulta las [notas de actualización estable](https://getdrydock.com/docs/v1.7/updates).

<h2 align="center">Contenidos</h2>

- [Documentación](#documentation)
- [Inicio rápido](#quick-start)
- [Capturas de pantalla y demostración en vivo](#screenshots)
- [Por qué Drydock](#why-drydock)
- [Características](#features)
- [Integraciones admitidas](#supported-integrations)
- [Comparación de funciones](#feature-comparison)
- [Migración](#migration)
- [Hoja de ruta](#roadmap)
- [Historia de las estrellas](#star-history)
- [Construido con](#built-with)
- [Contribuir](#contributing)
- [Comunidad y soporte](#community-support)
- [Ecosistema CodesWhat](#codeswhat-ecosystem)

<h2 align="center" id="documentation">Documentación</h2>

| Recurso               | Enlace                                                                                                                                 |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Sitio web             | [obtenerdrydock.com](https://getdrydock.com/)                                                                          |
| Demostración en vivo  | [demo.getdrydock.com](https://demo.getdrydock.com)                                                     |
| Documentos            | [getdrydock.com/docs](https://getdrydock.com/docs)                                                                     |
| Configuración         | [Configuración](https://getdrydock.com/docs/configuration)                                                                             |
| Inicio rápido         | [Inicio rápido](https://getdrydock.com/docs/quickstart)                                                                                |
| Registro de cambios   | [`CHANGELOG.md`](CHANGELOG.md)                                                                                                         |
| Deprecations          | [`DEPRECATIONS.md`](DEPRECATIONS.md)                                                                                                   |
| Hoja de ruta          | Consulte la sección [Hoja de ruta](#roadmap) más abajo                                                                                |
| Contribuyendo         | [`CONTRIBUTING.md`](CONTRIBUTING.md)                                                                                                   |
| Código de conducta    | [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)                                                                                             |
| Governance            | [`GOVERNANCE.md`](GOVERNANCE.md)                                                                                                       |
| Garantía de seguridad | [`SECURITY-ASSURANCE.md`](SECURITY-ASSURANCE.md)                                                                                       |
| Política de seguridad | [`SECURITY.md`](SECURITY.md)                                                                                                           |
| Problemas             | [Problemas de GitHub](https://github.com/CodesWhat/drydock/issues)                                                                     |
| Discusiones           | [Discusiones de GitHub](https://github.com/CodesWhat/drydock/discussions): se aceptan solicitudes de funciones e ideas |

<hr>

<h2 align="center" id="quick-start">Inicio rápido</h2>

**Recomendado: use un proxy de socket** para restringir a qué puntos finales de la API de Docker puede acceder Drydock. Esto evita darle al contenedor acceso completo al socket Docker.

> **Nota:** Compose trata `$` como sintaxis de interpolación de variables, por lo que un hash argon2id pegado con un solo `$` llega a Drydock dañado. Duplique cada `$` como `$$` al pegar el hash real, por ejemplo `$$argon2id$$v=19$$m=65536,t=3,p=4$$salt$$hash`.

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
<summary>Alternativa: <a href="https://github.com/CodesWhat/sockguard">sockguard</a> proxy de socket</summary>

[sockguard](https://github.com/CodesWhat/sockguard) es un filtro de socket Docker de denegación predeterminado del mismo ecosistema CodesWhat, con un ajuste preestablecido creado para drydock:

> **Nota:** Compose trata `$` como sintaxis de interpolación de variables, por lo que un hash argon2id pegado con un solo `$` llega a Drydock dañado. Duplique cada `$` como `$$` al pegar el hash real, por ejemplo `$$argon2id$$v=19$$m=65536,t=3,p=4$$salt$$hash`.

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

Defina `DOCKER_SOCK_GID` con `export DOCKER_SOCK_GID=$(stat -c '%g' /var/run/docker.sock)`, guarde el [ajuste preestablecido `drydock.yaml`](https://github.com/CodesWhat/sockguard/blob/main/app/configs/drydock.yaml) de sockguard como `./sockguard.yaml` y no publique el puerto `2375`.

</details>

<details>
<summary>Alternativa: inicio rápido con montaje directo en enchufe</summary>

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

> **Advertencia:** El acceso directo al socket otorga al contenedor control total sobre el demonio Docker. Utilice la configuración de proxy de socket anterior para implementaciones de producción. Consulte la [Guía de seguridad de Docker Socket](https://getdrydock.com/docs/configuration/watchers#docker-socket-security) para conocer todas las opciones, incluido TLS remoto y Docker sin raíz.
>
> Use comillas simples alrededor del valor del hash, como se muestra. Las comillas dobles permiten que el shell expanda `$` antes de que docker lo vea, dañando un hash argon2id real.

</details>

> Genere un hash de contraseña (`argon2` CLI: instálelo a través de su administrador de paquetes):
>
> ```bash
> echo -n "yourpassword" | argon2 $(openssl rand -base64 32) -id -m 16 -t 3 -p 4 -l 64 -e
> ```
>
> O con Node.js 24.7+ (no se necesitan paquetes adicionales):
>
> ```bash
> node -e 'const c=require("node:crypto");const s=c.randomBytes(32);const h=c.argon2Sync("argon2id",{message:process.argv[1],nonce:s,memory:65536,passes:3,parallelism:4,tagLength:64});console.log("argon2id$65536$3$4$"+s.toString("base64")+"$"+h.toString("base64"));' "yourpassword"
> ```
>
> Drydock v1.6 acepta solo hash de autenticación básica argon2id. Se rechazan los hashes heredados `{SHA}`, `$apr1$`/`$1$`, `crypt` y de texto sin formato; regenerarlos antes de actualizar.
> La autenticación es **requerida de forma predeterminada**. Consulte los [auth docs](https://getdrydock.com/docs/configuration/authentications) para OIDC, acceso anónimo y otras opciones.
> El acceso anónimo debe confirmarse explícitamente con `DD_ANONYMOUS_AUTH_CONFIRM=true` tanto en instalaciones nuevas como actualizadas. Sin esa confirmación, una instancia sin autenticación configurada o con autenticación anónima no confirmada se inicia cerrada de forma segura: las solicitudes protegidas de la API devuelven `401`, las rutas públicas de descubrimiento y estado de autenticación siguen disponibles y `/health` devuelve `503`.

La imagen no incluye binarios de escáner. Con `DD_SECURITY_SCANNER=grype`, Drydock ejecuta Grype, Syft y cosign en contenedores worker fijados.

Probado con Docker Engine 24 a 29 (prueba de humo del 2026-12-03 con 1.9.0-rc.4). En cada uno de esos motores Drydock lista un contenedor vigilado, detecta la etiqueta más nueva y lo actualiza.

Consulte la [guía de inicio rápido](https://getdrydock.com/docs/quickstart) para Docker Compose, seguridad de socket, proxy inverso y registros alternativos.

Los cambios de cada versión están en [`CHANGELOG.md`](CHANGELOG.md) y en la página de [GitHub Releases](https://github.com/CodesWhat/drydock/releases).

<hr>

<h2 align="center" id="screenshots">Capturas de pantalla y demostración en vivo</h2>

<p align="center">
  <img src="docs/assets/drydock-demo.gif" alt="Drydock detecting and applying a container update" width="880">
</p>

<p align="center"><em>Detecte una actualización, vea exactamente qué cambios y aplíquela. Se manejan copias de seguridad, verificación de estado y reversión.</em></p>

<table>
<tbody><tr>
<td width="50%" align="center"><strong>Luz</strong></td>
<td width="50%" align="center"><strong>oscuro</strong></td>
</tr>
<tr>
<td><img src="docs/assets/drydock-dashboard-light.png" alt="Dashboard Light"></td>
<td><img src="docs/assets/drydock-dashboard-dark.png" alt="Dashboard Dark"></td>
</tr>
</tbody></table>

<div align="center">

**¿Por qué mirar capturas de pantalla cuando puedes experimentarlo tú mismo?**

<a href="https://demo.getdrydock.com"><img src="https://img.shields.io/badge/Try_the_Live_Demo-4f46e5?style=for-the-badge&logo=data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyNCIgaGVpZ2h0PSIyNCIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJub25lIiBzdHJva2U9IndoaXRlIiBzdHJva2Utd2lkdGg9IjIiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI+PHBvbHlnb24gcG9pbnRzPSI2IDMgMjAgMTIgNiAyMSA2IDMiLz48L3N2Zz4=&logoColor=white" alt="Try the Live Demo" height="36"></a>

Totalmente interactivo: interfaz de usuario real, datos simulados, no requiere instalación. Se ejecuta completamente en el navegador.

</div>

<hr>

<h2 align="center" id="why-drydock">Por qué Drydock</h2>

Las imágenes de los contenedores quedan obsoletas silenciosamente. Una imagen base parchea un CVE, una aplicación corta una versión, una etiqueta se mueve. A menos que esté observando cada registro manualmente, sus contenedores en ejecución se retrasan hasta que algo se rompe o es explotado.

La mayoría de las herramientas obligan a hacer concesiones. Los actualizadores automáticos (Ouroboros y similares) se activan y reinician con poca visibilidad o control, y ahora prácticamente no reciben mantenimiento. Los paneles (Portainer) administran contenedores pero no están diseñados para inteligencia de actualización. Drydock es **monitor primero**: observa 27 registros y le dice exactamente qué cambió (mayor, menor, parche o resumen) antes de que suceda algo, luego actúa solo cuando usted lo permite. Y va más allá que cualquiera de ellos. El escaneo de vulnerabilidades Trivy/Grype bloquea actualizaciones no seguras, cosign verifica firmas, las copias de seguridad de imágenes previas a la actualización se revierten automáticamente en caso de falla en la verificación de estado, los agentes distribuidos cubren hosts remotos y 34 integraciones de notificaciones y acciones cierran el ciclo. El ciclo de vida completo de la actualización, con una interfaz de usuario web y una API REST.

<hr>

<h2 align="center" id="features">Características</h2>

| | Característica | Descripción |
| --- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 🔭  | **Monitorizar primero la detección**                      | Observa cada contenedor en ejecución y clasifica cada actualización disponible como principal, menor, parche o resumen antes de que suceda algo. Nada cambia hasta que tú lo digas.                                                                                                                                                                                                                                                                                                                                                                                                                |
| 📦  | **27 proveedores de registro**                            | Docker Hub, GHCR, ECR, ACR, GCR, GAR, GitLab, Quay, Harbor, Artifactory, Nexus y 16 más. Público y privado, en la nube y autohospedado, con autenticación y TLS por registro.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 🔔  | **34 activadores**                                        | 28 canales de notificación (Slack, Discord, Telegram, Teams, SMTP, MQTT, ntfy, NATS, AMQP y más) además de acciones de Docker, Docker Compose, Portainer y Command (más GitHub Dispatch y GitLab Pipeline desde la v1.9), con plantillas por evento/proveedor, vista previa en vivo, filtrado de umbral y modo por lotes.                                                                                                                                                                                                                                                                                                                                                    |
| 🥊  | **Update Bouncer**                                        | El escaneo de vulnerabilidades Trivy/Grype bloquea las actualizaciones no seguras antes de que se implementen, con verificación de firma Cosign y generación de SBOM (CycloneDX y SPDX).                                                                                                                                                                                                                                                                                                                                                                                                        |
| ↩️  | **Copia de seguridad de imágenes y reversión automática** | Instantáneas de imágenes previas a la actualización con retención configurable, reversión automática en caso de falla en la verificación de estado y reversión manual con un solo clic desde la interfaz de usuario.                                                                                                                                                                                                                                                                                                                                                                                               |
| 🪝  | **Ganchos de ciclo de vida**                              | Comandos de shell previos y posteriores a la actualización a través de etiquetas de contenedor, con tiempos de espera por gancho y control de cancelación en caso de falla.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 🗂️ | **Actualizaciones Docker Compose**                        | Extraiga y vuelva a crear servicios de Compose a través de la API Docker Engine con parches de imágenes que preservan YAML.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 🎛️ | **Política por contenedor**                               | Las reglas de etiquetas Regex y el enrutamiento de activación utilizan etiquetas `dd.*`, y las reglas de madurez y de omisión también se pueden definir con etiquetas `dd.updatePolicy.*`; posponer, fijar y las ventanas de mantenimiento se almacenan a través de UI/API o la configuración del observador.                                                                                                                                                                                                                                                                                                                                                                          |
| 🛰️ | **Agentes distribuidos**                                  | Supervise hosts Docker remotos mediante SSE. Los agentes Portwing 0.9.0+ funcionan por Standard HTTP entrante o transporte WebSocket Edge saliente; Drydock 1.6.0-rc.11+ puede ejecutar en el controlador comprobaciones nativas de registros y actualizaciones Docker individuales o por lotes a través de cualquiera de las rutas autenticadas. Edge también transporta registros continuos sin puerto de entrada; `DD_EXPERIMENTAL_PORTWING=false` sigue siendo la desactivación de emergencia. |
| 🖥️ | **Panel web**                                             | Interfaz de usuario de Vue 3 con una cuadrícula de widgets personalizable sin dependencia, vistas de tablas/tarjetas responsivas, actualizaciones SSE en vivo, controles de campana de notificación y detalles, registros y estadísticas por contenedor.                                                                                                                                                                                                                                                                                                                                                           |
| 🔗  | **API REST y webhooks**                                   | Puntos finales autenticados por token para activación de actualizaciones y vigilancia de CI/CD, además de ingesta de webhooks de registro firmados para eventos push.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 🔐  | **Autenticación OIDC**                                    | Asegure el tablero con OpenID Connect (Authelia, Auth0, Authentik). De forma predeterminada, todos los flujos de autenticación deniegan el acceso ante cualquier fallo (fail-closed).                                                                                                                                                                                                                                                                                                                                                                                              |
| 📈  | **Métricas Prometheus**                                   | Punto final `/metrics` incorporado con omisión de autenticación opcional para pilas de monitoreo Prometheus y Grafana.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 🌍  | **17 configuraciones regionales de UI**                   | Sistema de traducción completamente cableado con inglés completo y 16 configuraciones regionales mantenidas por la comunidad sincronizadas a través de Crowdin, conmutables en Config.                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 🔒  | **Expresión regular inmune a ReDoS**                      | Cada patrón de etiquetas proporcionado por el usuario se compila a través de re2js (un puerto RE2 JS puro) para una coincidencia de tiempo lineal que no puede detenerse por un patrón de retroceso catastrófico.                                                                                                                                                                                                                                                                                                                                                                               |

<hr>

<h2 align="center" id="supported-integrations">Integraciones admitidas</h2>

### Registros (27)

Docker Hub · GHCR · ECR · ACR · GCR · GAR · GitLab · Quay · LSCR · Harbor · Artifactory · Nexus · Gitea · Forgejo · Codeberg · MAU · TrueForge · Personalizado · DOCR · DHI · IBM Cloud · Oracle Cloud · Alibaba Cloud · Elastic · Linode · Scaleway · ProGet

### Acciones (6)

Docker · Docker Compose · Portainer · Command

Novedades de la v1.9: GitHub Dispatch · GitLab Pipeline

### Notificaciones (28)

Apprise · Discord · Google Chat · Gotify · HTTP · IFTTT · Kafka · Matrix · Mattermost · MQTT · MS Teams · NTFY · Pushover · Rocket.Chat · Slack · SMTP · Telegram

Novedades de la v1.9: AMQP · Bark · NATS · Opsgenie · PagerDuty · Prowl · Signal · Uptime Kuma · WhatsApp · XMPP · Zulip

### Autenticación

Anónimo (suscripción a través de `DD_ANONYMOUS_AUTH_CONFIRM=true`) · Básico (nombre de usuario + hash de contraseña) · OIDC (Authelia, Auth0, Authentik). De forma predeterminada, todos los flujos de autenticación deniegan el acceso ante cualquier fallo (fail-closed).

### Update Bouncer

El escaneo de vulnerabilidades impulsado por Trivy o Grype bloquea las actualizaciones no seguras antes de que se implementen. Incluye verificación de firma Cosign y generación de SBOM (CycloneDX y SPDX).

<hr>

<h2 align="center" id="feature-comparison">Comparación de funciones</h2>

<details>
<summary><strong>¿Cómo se compara drydock con otras herramientas de actualización de contenedores?</strong></summary>

> ✅ = compatible &nbsp; ❌ = no compatible &nbsp; ⚠️ = parcial/limitado &nbsp; ? = sin confirmar

<h4 align="center">Gestores de actualizaciones</h4>

<table>
<thead>
<tr>
<th width="32%">Característica</th>
<th width="17%" align="center">drydock</th>
<th width="17%" align="center">WUD</th>
<th width="17%" align="center">Diun</th>
</tr>
</thead>
<tbody>
<tr><td>Mantenimiento activo</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Interfaz web / panel</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Actualización automática de contenedores</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Actualizaciones de Docker Compose</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Actualizaciones compatibles con SemVer</td><td align="center">✅</td><td align="center">✅</td><td align="center">⚠️</td></tr>
<tr><td>Monitorización de digest</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Filtrado por umbral de actualización (major/minor/patch/digest)</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Orden de actualización según dependencias</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Watchers de Swarm / Kubernetes / Nomad</td><td align="center">❌</td><td align="center">⚠️</td><td align="center">✅</td></tr>
<tr><td>Cola de aprobaciones pendientes (v1.8)</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td></tr>
<tr><td>Copia y reversión de imágenes</td><td align="center">✅</td><td align="center">⚠️</td><td align="center">❌</td></tr>
<tr><td>Hooks del ciclo de vida (antes/después)</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Análisis de vulnerabilidades</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td></tr>
<tr><td>Registro de auditoría</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td></tr>
<tr><td>RBAC / roles multiusuario</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Autenticación OIDC / SSO</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Canales de activación / notificación</td><td align="center">34</td><td align="center">33</td><td align="center">17</td></tr>
<tr><td>MQTT / Home Assistant</td><td align="center">✅</td><td align="center">✅</td><td align="center">⚠️</td></tr>
<tr><td>Proveedores de registro</td><td align="center">27</td><td align="center">25</td><td align="center">⚠️</td></tr>
<tr><td>API REST</td><td align="center">✅</td><td align="center">✅</td><td align="center">⚠️</td></tr>
<tr><td>API de webhooks para CI/CD</td><td align="center">✅</td><td align="center">⚠️</td><td align="center">❌</td></tr>
<tr><td>Tokens / claves de API con alcance</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Modo de ejecución única (ejecuta y termina)</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Métricas de Prometheus</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Agentes distribuidos (remotos)</td><td align="center">✅</td><td align="center">⚠️</td><td align="center">❌</td></tr>
<tr><td>Agrupación de contenedores / stacks</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Iniciar/detener/reiniciar/actualizar contenedores</td><td align="center">✅</td><td align="center">⚠️</td><td align="center">❌</td></tr>
<tr><td>Visor de registros del contenedor</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td></tr>
</tbody>
</table>

> WUD 9.0 a 9.5 (septiembre a octubre de 2026) añadió RBAC con los roles administrador, lectura-escritura y solo lectura, tokens de API personales con alcance, SQLite, watchers de Swarm, Kubernetes y Nomad (solo observan, salvo Nomad), un modo de ejecución única para CI, hooks pre/post y de ciclo de vida con exec, reversión automática ante fallos de HEALTHCHECK y webhooks de registro autenticados. Marcas parciales: la reversión de WUD deshace una actualización fallida por HEALTHCHECK pero no guarda copia de la imagen, sus webhooks son comprobaciones por notificación push del registro y no una API de CI general, y su botón de actualización manual solo cubre actualizaciones. El modo de ejecución única de WUD (`--fail-on-update`) y el comando `scan` de drydock condicionan la CI a códigos de salida; Diun se ejecuta una vez y termina cuando no hay programación, pero no devuelve un código de salida según las actualizaciones.

<h4 align="center">Plataformas de gestión</h4>

<table>
<thead>
<tr>
<th width="32%">Característica</th>
<th width="17%" align="center">drydock</th>
<th width="17%" align="center">Arcane</th>
<th width="17%" align="center">Komodo</th>
<th width="17%" align="center">Dockhand</th>
</tr>
</thead>
<tbody>
<tr><td>Mantenimiento activo</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Interfaz web / panel</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Actualización automática de contenedores</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Actualizaciones de Docker Compose</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Actualizaciones compatibles con SemVer</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td><td align="center">✅</td></tr>
<tr><td>Monitorización de digest</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Filtrado por umbral de actualización (major/minor/patch/digest)</td><td align="center">✅</td><td align="center">❌</td><td align="center">⚠️</td><td align="center">⚠️</td></tr>
<tr><td>Orden de actualización según dependencias</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">?</td></tr>
<tr><td>Cola de aprobaciones pendientes (v1.8)</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td><td align="center">❌</td></tr>
<tr><td>Copia y reversión de imágenes</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td><td align="center">❌</td></tr>
<tr><td>Análisis de vulnerabilidades</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td><td align="center">✅</td></tr>
<tr><td>Registro de auditoría</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">⚠️</td></tr>
<tr><td>RBAC / roles multiusuario</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">⚠️</td></tr>
<tr><td>Autenticación OIDC / SSO</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Canales de activación / notificación</td><td align="center">34</td><td align="center">11+</td><td align="center">5</td><td align="center">15+</td></tr>
<tr><td>MQTT / Home Assistant</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td><td align="center">✅</td></tr>
<tr><td>Proveedores de registro</td><td align="center">27</td><td align="center">⚠️</td><td align="center">⚠️</td><td align="center">⚠️</td></tr>
<tr><td>Métricas de Prometheus</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td><td align="center">✅</td></tr>
<tr><td>Agentes distribuidos (remotos)</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Agrupación de contenedores / stacks</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">?</td></tr>
</tbody>
</table>

> También comparados: Dozzle v11 añade comprobaciones de actualización por digest, actualización automática masiva y programada, intercambio seguro y limpieza, pero es ante todo un visor de logs y no tiene columna aquí. La columna de Komodo cubre sondeo y actualización automática solo por digest, Swarm, permisos y alertadores.
>
> Recopilado de la documentación y los repositorios públicos de cada proyecto, 29-08-2026. WUD, Dozzle y Komodo revisados de nuevo el 22-10-2026.
> Se aceptan contribuciones si alguna información es inexacta.

</details>

<hr>

<h2 align="center" id="migration">Migración</h2>

<details>
<summary><strong>Migrando desde WUD (¿Qué pasa Docker?)</strong></summary>

Drydock v1.6 ya no carga variables de entorno `WUD_*` o etiquetas `wud.*` en tiempo de ejecución. Vuelva a escribirlos antes de iniciar el servicio actualizado; El estado persistente aún migra automáticamente. Para reescribir la configuración con los nombres `DD_*` y `dd.*`, ejecute esto desde la carpeta que contiene sus archivos. El primer comando muestra una vista previa y el segundo escribe los cambios. Indique solo los archivos que tenga y use el nombre real de su archivo Compose.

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
<summary><strong>Migración desde Watchtower</strong></summary>

Drydock puede convertir las etiquetas de Watchtower que tienen un equivalente en Drydock. La [guía muestra cómo previsualizar los cambios en tu archivo de Compose](https://getdrydock.com/docs/guides/migrating-from-watchtower#convert-your-compose-files) con un contenedor desechable. El informe muestra lo que se convirtió. Migre a mano todas las variables `WATCHTOWER_*` y las etiquetas sin equivalente en Drydock. La guía completa está en la [guía de migración desde Watchtower](https://getdrydock.com/docs/guides/migrating-from-watchtower).

</details>

<hr>

<h2 align="center" id="roadmap">Hoja de ruta</h2>

<details>
<summary><strong>Temas y aspectos destacados de la versión</strong></summary>

Esta dirección cubre al menos los próximos doce meses, hasta octubre de 2027.
Solo temas generales; consulte [CHANGELOG.md](CHANGELOG.md) para conocer el detalle de cada versión.

| Versión                                      | Tema                                               | Aspectos destacados                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **v1.3.x** ✅ | Seguridad y Estabilidad                            | Escaneo Trivy, Update Bouncer, SBOM, 7 nuevos registros, 4 nuevos activadores, motor re2js regex                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **v1.4.x** ✅ | Modernización y refuerzo de la interfaz de usuario | Tailwind 4 + componentes personalizados, 6 temas, paleta Cmd/K, OpenAPI 3.1, actualizaciones YAML nativas de redacción, escaneo de doble ranura, refuerzo OIDC                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **v1.5.0** ✅ | Observabilidad e i18n                              | división de taxonomía de activación (`DD_ACTION_*`/`DD_NOTIFICATION_*`), visor de registros WebSocket, personalización del panel, monitoreo de recursos, bandeja de salida de notificaciones + DLQ, resumen de escaneo de seguridad, 17 configuraciones regionales, reproducción de ID del último evento SSE, acceso telefónico al agente perimetral con autenticación Ed25519 (experimental, `DD_EXPERIMENTAL_PORTWING=true`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **v1.5.1** ✅ | Seguridad y mantenimiento                          | Corrección de autenticación de extracción GCR/GAR, finalización de TLS de registro (M-2), refuerzo de inyección de env-var de gancho, compatibilidad con `DD_SESSION_SECRET__FILE`, redacción de credenciales de volcado de depuración, verificación de permisos de archivos secretos, corrección de bloqueo de puerta de madurez, traducibilidad completa de la interfaz de usuario + traducciones de la comunidad, puerta de aplicación automática de ventana de mantenimiento, visualización del tiempo de actividad del contenedor, versión de software de superficie dividida de columna Etiqueta/Versión (etiqueta OCI, con escritura dual `dd.inspect.tag.path` + opción de enrutamiento `dd.inspect.tag.version-only`), opción de coincidencia de prefijo de montaje de composición, var de plantilla `${currentReleaseNotes}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **v1.5.2** ✅ | Política y confiabilidad de etiquetas fijadas      | Retención de política de madurez/omisión/posposición segura para recreación, detección de reconstrucción de resumen de etiquetas fijadas e información informativa de la misma familia, limpieza de candidatos de reversión, prevención de cascada de reversión, preservación de MAC explícito y comportamiento de omisión de registro de imágenes locales                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **v1.6.0** ✅ | Notificaciones, políticas y comunicados Intel      | Plantillas de notificación por regla/por activador con vista previa en vivo, preferencias de campana de notificación, sincronización de preferencias entre dispositivos, cuadrícula de panel personalizado sin dependencia ([#281](https://github.com/CodesWhat/drydock/issues/281)), política de actualización declarativa ([#320](https://github.com/CodesWhat/drydock/issues/320)), cuenta regresiva de estabilización de madurez + visibilidad inmediata del candidato + anulación manual ([#406](https://github.com/CodesWhat/drydock/discussions/406)), panel de estado de actualización procesable y global Modo de actualización `notify` / `manual` / `auto` ([#325](https://github.com/CodesWhat/drydock/discussions/325)), herencia de políticas de etiquetas de observador/imgset/contenedor más actual apilada → visibilidad de etiquetas fijadas más nuevas ([#498](https://github.com/CodesWhat/drydock/issues/498)), fuente estandarizada de 44 px/notas de la versión/acciones de recursos de registro en tablas, tarjetas y detalles ([#295](https://github.com/CodesWhat/drydock/discussions/295)), notificaciones de eventos de estado de salud ([#198](https://github.com/CodesWhat/drydock/discussions/198)), Home Assistant MQTT bidireccional, vistas responsivas de tablas/listas de tarjetas, Trivy/Grype/análisis a través de comandos o backends de Docker-worker anclados, controles activos/de extracción de activos del escáner, deduplicación fuera del montón Almacenamiento SBOM, corrección de escaneo largo de Trivy ([#490](https://github.com/CodesWhat/drydock/issues/490)), advertencias de migración de taxonomía de activación, eliminaciones de compatibilidad v1.6, higiene de documentos/API y finalización de migración de `/api` → `/api/v1` con una cuña de compatibilidad de página de inicio/tarjeta wud opcional (`DD_COMPAT_WUDCARD`). |
| **v1.7.0** ✅ | Actualizaciones inteligentes y UX | Ordenamiento de actualizaciones consciente de la dependencia ([#219](https://github.com/CodesWhat/drydock/discussions/219)), política de actualización por acción ([#511](https://github.com/CodesWhat/drydock/discussions/511)), reloj unificado de madurez/antigüedad de actualizaciones, enlaces de puertos en los que se puede hacer clic, atajos de teclado, PWA, revisión de contraste del tema oscuro (WCAG 2.2) ([#850](https://github.com/CodesWhat/drydock/issues/850), [#865](https://github.com/CodesWhat/drydock/discussions/865)), eliminación de `DD_TRIGGER_*` (fin de la ventana de obsolescencia de v1.5.0), curl eliminado de la imagen |
| **v1.8.0** ✅ | Gestión de flotas y configuración en vivo | **Publicada el 2026-12-07; v1.8.1 (2026-12-14) es la versión de mantenimiento con actualizaciones de seguridad de dependencias:** SQLite, cola de aprobación, configuración YAML, editores acotados de políticas de observadores/notificaciones/acciones y plantillas de resúmenes de seguridad, actualizaciones paralelas y masivas selectivas ([#232](https://github.com/CodesWhat/drydock/discussions/232)), interfaz de dependencias, inventario y limpieza de imágenes, estado de flota y actualización de inventario, agrupación por etiquetas compartible, enrutamiento por grupo exacto solo para notificaciones ([#1251](https://github.com/CodesWhat/drydock/pull/1251)), políticas persistentes de grupo con restricciones de acciones, vista y editor de la política efectiva, ajustes de Drydock sobre la configuración del contenedor definida por etiquetas, inicio de sesión TOTP con códigos de recuperación, ventanas de mantenimiento solo para instalaciones ([#946](https://github.com/CodesWhat/drydock/discussions/946)), autenticación propia, claves API con alcance limitado ([#469](https://github.com/CodesWhat/drydock/discussions/469)) y progreso/dispositivos de Home Assistant ([#210](https://github.com/CodesWhat/drydock/discussions/210)). **Pendiente:** La configuración en vivo ampliada requiere decisiones sobre quién controla los ajustes. |
| **v1.9.0** | Profundidad de políticas y ecosistema | **Disponible para pruebas en v1.9.0-rc.14; GA pendiente:** candidatos por tipo de actualización y límites de versión en ejecución, filtros de inclusión/exclusión del watcher, actor, filtro, exportación y retención de auditoría, roles viewer, operator y admin para acceso Basic y anónimo, lista de permitidos de inicio de sesión OIDC, alertas de estado de contenedores (incluidos agentes y Portwing), reversión sin healthcheck, rechazo de una línea menor o mayor completa, política de limpieza programada y por umbral, vía rápida de seguridad, resumen de versión y botones de Home Assistant, triggers de reconstrucción de GitHub dispatch y GitLab pipeline, proveedor de watcher de archivo, horas silenciosas y silencios, imágenes creadas localmente monitoreadas contra su base upstream, paradas de actualización obligatorias, RBAC con mapeo de grupos OIDC. |
| **v1.10** | En desarrollo | Explorador de volúmenes locales para administradores, `DD_UPDATE_CROSS_HOST_ORDERING=true` |
| **v2.0+** | Expansión de plataforma y más allá | Vigilantes de Swarm, terminal web, LDAP/AD, Kubernetes (v3.x) |

**Estado de versiones y actualización:** v1.8.1 es la última versión estable (GA el 14-12-2026, promovida desde v1.8.1-rc.1) y equivale a v1.8.0 más actualizaciones de seguridad de dependencias; v1.8.0 salió el 07-12-2026 (desde v1.8.0-rc.18). v1.7.1 es la versión estable de mantenimiento anterior (GA el 11-11-2026, promovida desde v1.7.1-rc.7). v1.9.0-rc.14 es para pruebas opcionales, y la documentación 1.7 publicada se conserva aparte de la documentación 1.9 activa.

**Compatibilidad:** v1.7 elimina las entradas heredadas de triggers, curl y `/api/auth/methods`. v1.8 cambia la identidad de las entidades MQTT y la antigua respuesta de `/auth/strategies`. `PUT /api/v1/settings` sigue disponible durante toda la API v1 y no hay fecha de eliminación; cambia a `PATCH` antes de pasar a API v2. `/api/auth/status` sigue siendo compatible.

**Rotación de Portwing:** el controlador de Drydock admite la rotación escalonada desde v1.8.0-rc.1. La [guía de compatibilidad publicada de Portwing v1.2.0](https://github.com/CodesWhat/portwing/blob/v1.2.0/COMPATIBILITY.md#controller-assisted-rotation) incluye Portwing v1.x estable, desde v1.0, junto con Drydock v1.8.0-rc.1 o posterior de la rama v1.8. Se requieren almacenamiento de claves administrado y la configuración y capacidades propias de cada modo. Un `202` de edge significa que se espera la reconexión, no que la rotación haya terminado. Para nuevas inscripciones Standard, usa la última versión compatible de Portwing v1.x indicada en su [política de seguridad](https://github.com/CodesWhat/portwing/security/policy). La corrección de inscripción se publicó por primera vez en v1.0.1.

**Requisitos pendientes de la comunidad:** Las actualizaciones y reinicios de dependencias entre hosts ([#219](https://github.com/CodesWhat/drydock/discussions/219)) son experimentales en v1.10 (`DD_UPDATE_CROSS_HOST_ORDERING=true`). La madurez por número de versiones ([#558](https://github.com/CodesWhat/drydock/discussions/558)) tiene su lógica de familias de versiones disponible para pruebas en v1.9.0-rc.14, con alternativa opcional por antigüedad y comprobación acotada de digests para alias con versión. El recuento histórico de digests de canales sin versión (`dd.channel.lag`) llegó en v1.9.0-rc.4. El orden de dependencias en un mismo host no cubre los hosts remotos. La vigilancia de imágenes creadas localmente contra su base upstream, con triggers de reconstrucción, está disponible para pruebas en v1.9.0-rc.14 ([#897](https://github.com/CodesWhat/drydock/discussions/897)). El valor predeterminado de digests del proceso ([#657](https://github.com/CodesWhat/drydock/discussions/657)) está disponible para pruebas en v1.9.0-rc.14 mediante `DD_DEFAULTS_WATCH_DIGEST`; cada agente se configura por separado. Estas entradas no prometen fechas de lanzamiento.

En la rama de desarrollo de v1.10, la vista previa muestra todos los servicios que comparten la etiqueta de imagen, incluso los detenidos. Drydock cambia la etiqueta una sola vez en el archivo de entorno. Tú ejecutas el despliegue con Compose ([#1831](https://github.com/CodesWhat/drydock/discussions/1831)). La lista de contenedores incluye autocompletado y filtros que puedes quitar por separado. Los campos se combinan con AND. Los enlaces de filtrado existentes siguen funcionando([#1502](https://github.com/CodesWhat/drydock/discussions/1502), [#1999](https://github.com/CodesWhat/drydock/issues/1999)).

</details>

<hr>

<h2 align="center" id="star-history">Historia de las estrellas</h2>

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

<h2 align="center" id="built-with">Construido con</h2>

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

<h2 align="center" id="contributing">Contribuir</h2>

Se agradecen informes de errores, correcciones, documentación y nuevos proveedores de activadores. Abra un PR aunque no esté terminado. [`CONTRIBUTING.md`](CONTRIBUTING.md) explica la configuración y cómo se completan los PR. Para ideas y preguntas, inicie una [discusión](https://github.com/CodesWhat/drydock/discussions).

<h2 align="center" id="community-support">Comunidad y soporte</h2>

Chat en tiempo real y soporte temprano: **[CodesWhat Discord](https://discord.gg/mWHCPJRzSx)**

Los errores y las solicitudes de funciones concretas van a **[GitHub Issues](https://github.com/CodesWhat/drydock/issues)**; las preguntas abiertas, ideas y demostraciones van a **[GitHub Discussions](https://github.com/CodesWhat/drydock/discussions)**; el chat en tiempo real ocurre en **[CodesWhat Discord](https://discord.gg/mWHCPJRzSx)**.

### Control de calidad de la comunidad

Gracias a los usuarios que ayudaron a probar las versiones candidatas v1.4.0 y v1.5.0 y reportaron errores:

[@RK62](https://github.com/RK62) &middot; [@flederohr](https://github.com/flederohr) &middot; [@rj10rd](https://github.com/rj10rd) &middot; [@larueli](https://github.com/larueli) &middot; [@Waler](https://github.com/Waler) &middot; [@ElVit](https://github.com/ElVit) &middot; [@begunfx](https://github.com/begunfx) &middot; [@Ra72xx](https://github.com/Ra72xx)

<h2 align="center" id="codeswhat-ecosystem">Parte del ecosistema CodesWhat</h2>

<table>
  <tbody><tr><th>Herramienta</th><th>Rol</th></tr>
  <tr><td><b>drydock</b></td><td>Monitoreo de actualizaciones de contenedores: interfaz de usuario web y motor de notificaciones</td></tr>
  <tr><td><a href="https://github.com/CodesWhat/portwing"><b>portwing</b></a></td><td>Agente Docker remoto: acceso seguro a nivel de socket desde Drydock o de forma independiente</td></tr>
  <tr><td><a href="https://github.com/CodesWhat/sockguard"><b>sockguard</b></a></td><td>Proxy de socket de Docker: filtro de lista permitida de denegación predeterminada que protege el socket</td></tr>
</tbody></table>

Estas tres herramientas están diseñadas para capas: sockguard filtra el socket, portwing lo expone de forma remota y drydock monitorea y actúa sobre el estado del contenedor.

Consulte el [COMPATIBILITY.md de portwing](https://github.com/CodesWhat/portwing/blob/main/COMPATIBILITY.md) para obtener la matriz de compatibilidad completa entre las tres herramientas.

Herramientas pequeñas y afiladas de un desarrollador y muchos agentes. Más en [codeswhat.com](https://codeswhat.com).

---

**[Licencia MIT](LICENSE)**

drydock nació como un fork de WUD (What's Up Docker), con licencia MIT y copyright 2019 de Manfred Martin. La atribución está en el archivo `NOTICE` en la raíz del repositorio.

<a href="https://github.com/CodesWhat">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/codeswhat-logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/codeswhat-logo-original.svg" />
    <img src="docs/assets/codeswhat-logo-original.svg" alt="CodesWhat" height="28">
  </picture>
</a>

<a href="#drydock">Volver arriba</a>

</div>
