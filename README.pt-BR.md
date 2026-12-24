<div align="center">

<p><a href="README.md">English</a> · <a href="README.es.md">Español</a> · <a href="README.pl.md">Polski</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a> · <strong>Português (Brasil)</strong> · <a href="README.tr.md">Türkçe</a></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/whale-logo-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/whale-logo.png" />
  <img src="docs/assets/whale-logo.png" alt="drydock" width="220">
</picture>

<a id="drydock"></a>
<h1>drydock</h1>

**Observador de atualização de imagem de contêiner, 27 registros, 34 provedores de notificação e ação.**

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
> **v1.9.0-rc.14 é uma versão de teste opcional.** Pare o Drydock e faça uma cópia de todo o diretório de dados antes de testar. A primeira inicialização importa os dados JSON para SQLite. Voltar a uma versão anterior exige restaurar a cópia prévia; alterações feitas apenas no SQLite não são transferidas de volta. Consulte [migração e descontinuações](DEPRECATIONS.md).

<!-- separate release and upgrade alerts -->

> [!WARNING]
> **Atualizando da 1.5.x ou anterior?** Mais reforços de segurança entram em vigor sem período de carência. Uma instância sem autenticação configurada, ou com autenticação anônima ativada mas não confirmada, agora falha de forma fechada após a atualização, assim como uma instalação nova: o contêiner continua em execução, solicitações protegidas da API retornam `401`, as rotas públicas de descoberta e status de autenticação permanecem disponíveis e `/health` retorna `503`. A interface SPA pode carregar, mas não lê dados protegidos. Defina `DD_ANONYMOUS_AUTH_CONFIRM=true` ou configure `DD_AUTH_BASIC_*`/OIDC antes de atualizar. O cookie da sessão muda de `connect.sid` para `drydock.sid`, desconectando todos os usuários uma vez. Gatilhos HTTP, o webhook Hass e buscas de ícones de registro agora usam DNS protegido, bloqueiam destinos de metadados de nuvem e link-local e nunca seguem redirecionamentos. Use `allowmetadata=true` somente no gatilho `DD_NOTIFICATION_HTTP_*` específico que realmente precisar. Consulte **[DEPRECATIONS.md](DEPRECATIONS.md#enforced-security-changes-no-deprecation-window)** para a orientação completa.

**Versão estável: [v1.8.1](https://github.com/CodesWhat/drydock/releases/tag/v1.8.1).** Versão de manutenção da linha 1.8: a v1.8.0 mais atualizações de segurança de dependências, incluindo a correção do `ws` para uma queda sem autenticação por `/api/portwing/ws` (GHSA-37g9-w4hg-h9qr), sem mudanças de código. Traz o armazenamento SQLite, a configuração por `drydock.yml`, a fila de aprovação, políticas de grupo, chaves de API com escopo e login com TOTP. Use `codeswhat/drydock:1.8.1` para fixar a versão. Antes de atualizar da v1.7, pare o Drydock, faça backup de todo o diretório de dados e atualize os agentes tradicionais junto com o controlador. A imagem promovida mantém a identificação de compilação `1.8.1-rc.1`. Veja o [changelog](CHANGELOG.md#181---2026-12-14).

Na v1.8.0, mantenha `DD_EXPERIMENTAL_PORTWING=false` até atualizar para a v1.8.1 ou posterior. Se você usou essa configuração como medida temporária, remova-a após a atualização e recrie o contêiner do controlador para que os agentes Edge possam se conectar.

**Versão estável de manutenção anterior: [v1.7.1](https://github.com/CodesWhat/drydock/releases/tag/v1.7.1).** Inclui correções na recriação de contêineres, ocultação de segredos do ambiente e atualizações de segurança. Use `codeswhat/drydock:1.7.1` para fixar a versão. A imagem promovida mantém a identificação de compilação `1.7.1-rc.7`. Faça backup do armazenamento e atualize os agentes tradicionais junto com o controlador. Veja as [notas de atualização estável](https://getdrydock.com/docs/v1.7/updates).

<h2 align="center">Conteúdo</h2>

- [Documentação](#documentation)
- [Início rápido](#quick-start)
- [Capturas de tela e demonstração ao vivo](#screenshots)
- [Por que Drydock](#why-drydock)
- [Recursos](#features)
- [Integrações suportadas](#supported-integrations)
- [Comparação de recursos](#feature-comparison)
- [Migração](#migration)
- [Roteiro](#roadmap)
- [História da estrela](#star-history)
- [Construído com](#built-with)
- [Contribuir](#contributing)
- [Comunidade e suporte](#community-support)
- [Ecossistema CodesWhat](#codeswhat-ecosystem)

<h2 align="center" id="documentation">Documentação</h2>

| Recurso                | Ligação                                                                                                                     |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Site                   | [getdrydock.com](https://getdrydock.com/)                                                                   |
| Demonstração ao vivo   | [demo.getdrydock.com](https://demo.getdrydock.com)                                          |
| Documentos             | [getdrydock.com/docs](https://getdrydock.com/docs)                                                          |
| Configuração           | [Configuração](https://getdrydock.com/docs/configuration)                                                                   |
| Início rápido          | [Início rápido](https://getdrydock.com/docs/quickstart)                                                                     |
| Registro de alterações | [`CHANGELOG.md`](CHANGELOG.md)                                                                                              |
| Deprecations           | [`DEPRECATIONS.md`](DEPRECATIONS.md)                                                                                        |
| Roadmap                | Consulte a seção [Roteiro](#roadmap) abaixo                                                                                  |
| Contribuindo           | [`CONTRIBUTING.md`](CONTRIBUTING.md)                                                                                        |
| Código de Conduta      | [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)                                                                                  |
| Governança             | [`GOVERNANCE.md`](GOVERNANCE.md)                                                                                            |
| Garantia de Segurança  | [`SECURITY-ASSURANCE.md`](SECURITY-ASSURANCE.md)                                                                            |
| Política de Segurança  | [`SECURITY.md`](SECURITY.md)                                                                                                |
| Problemas              | [Problemas do GitHub](https://github.com/CodesWhat/drydock/issues)                                                          |
| Discussões             | [Discussões no GitHub](https://github.com/CodesWhat/drydock/discussions) - solicitações de recursos e ideias são bem-vindas |

<hr>

<h2 align="center" id="quick-start">Início rápido</h2>

**Recomendado: use um proxy de soquete** para restringir quais endpoints da API Docker que Drydock podem acessar. Isso evita dar ao contêiner acesso total ao soquete Docker.

> **Nota:** O Compose trata `$` como sintaxe de interpolação de variáveis, então um hash argon2id colado com um único `$` chega ao Drydock corrompido. Duplique cada `$` para `$$` ao colar o hash real, por exemplo `$$argon2id$$v=19$$m=65536,t=3,p=4$$salt$$hash`.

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
<summary>Alternativa: <a href="https://github.com/CodesWhat/sockguard">sockguard</a> proxy de soquete</summary>

[sockguard](https://github.com/CodesWhat/sockguard) é um filtro de soquete Docker de negação padrão do mesmo ecossistema CodesWhat, com uma predefinição criada para drydock:

> **Nota:** O Compose trata `$` como sintaxe de interpolação de variáveis, então um hash argon2id colado com um único `$` chega ao Drydock corrompido. Duplique cada `$` para `$$` ao colar o hash real, por exemplo `$$argon2id$$v=19$$m=65536,t=3,p=4$$salt$$hash`.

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

Defina `DOCKER_SOCK_GID` com `export DOCKER_SOCK_GID=$(stat -c '%g' /var/run/docker.sock)`, salve a [predefinição `drydock.yaml`](https://github.com/CodesWhat/sockguard/blob/main/app/configs/drydock.yaml) do sockguard como `./sockguard.yaml` e não publique a porta `2375`.

</details>

<details>
<summary>Alternativa: início rápido com montagem direta em soquete</summary>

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

> **Aviso:** O acesso direto ao soquete concede ao contêiner controle total sobre o daemon do Docker. Use a configuração do proxy de soquete acima para implantações de produção. Consulte o [Guia de segurança do soquete Docker](https://getdrydock.com/docs/configuration/watchers#docker-socket-security) para todas as opções, incluindo TLS remoto e Docker sem raiz.
>
> Use aspas simples ao redor do valor do hash, como mostrado. Aspas duplas ainda permitem que o shell expanda `$` antes que o docker o veja, corrompendo um hash argon2id real.

</details>

> Gere um hash de senha (`argon2` CLI — instale através do seu gerenciador de pacotes):
>
> ```bash
> echo -n "yourpassword" | argon2 $(openssl rand -base64 32) -id -m 16 -t 3 -p 4 -l 64 -e
> ```
>
> Ou com Node.js 24.7+ (sem necessidade de pacotes extras):
>
> ```bash
> node -e 'const c=require("node:crypto");const s=c.randomBytes(32);const h=c.argon2Sync("argon2id",{message:process.argv[1],nonce:s,memory:65536,passes:3,parallelism:4,tagLength:64});console.log("argon2id$65536$3$4$"+s.toString("base64")+"$"+h.toString("base64"));' "yourpassword"
> ```
>
> Drydock v1.6 aceita apenas hashes de autenticação básicos argon2id. `{SHA}` legado, `$apr1$`/`$1$`, `crypt` e hashes de texto simples são rejeitados; regenere-os antes de atualizar.
> A autenticação é **exigida por padrão**. Consulte o [auth docs](https://getdrydock.com/docs/configuration/authentications) para OIDC, acesso anônimo e outras opções.
> O acesso anônimo deve ser confirmado explicitamente com `DD_ANONYMOUS_AUTH_CONFIRM=true` em instalações novas e atualizadas. Sem essa confirmação, uma instância sem autenticação configurada ou com autenticação anônima não confirmada inicia fechada: solicitações protegidas da API retornam `401`, as rotas públicas de descoberta e status de autenticação continuam disponíveis e `/health` retorna `503`.

A imagem não inclui binários de scanner. Com `DD_SECURITY_SCANNER=grype`, o Drydock executa Grype, Syft e cosign em contêineres worker fixados.

Testado com Docker Engine 24 a 29 (teste de fumaça de 2026-12-03 com 1.9.0-rc.4). Em cada um desses mecanismos o Drydock lista um contêiner monitorado, vê a tag mais nova e o atualiza.

Consulte o [Guia de início rápido](https://getdrydock.com/docs/quickstart) para Docker Compose, segurança de soquete, proxy reverso e registros alternativos.

As mudanças de cada versão estão no [`CHANGELOG.md`](CHANGELOG.md) e na página de [GitHub Releases](https://github.com/CodesWhat/drydock/releases).

<hr>

<h2 align="center" id="screenshots">Capturas de tela e demonstração ao vivo</h2>

<p align="center">
  <img src="docs/assets/drydock-demo.gif" alt="Drydock detecting and applying a container update" width="880">
</p>

<p align="center"><em>Identifique uma atualização, veja exatamente o que muda e aplique-a. Backup, verificação de integridade e reversão tratados.</em></p>

<table>
<tbody><tr>
<td width="50%" align="center"><strong>Luz</strong></td>
<td width="50%" align="center"><strong>Escuro</strong></td>
</tr>
<tr>
<td><img src="docs/assets/drydock-dashboard-light.png" alt="Dashboard Light"></td>
<td><img src="docs/assets/drydock-dashboard-dark.png" alt="Dashboard Dark"></td>
</tr>
</tbody></table>

<div align="center">

**Por que olhar as capturas de tela quando você mesmo pode experimentar?**

<a href="https://demo.getdrydock.com"><img src="https://img.shields.io/badge/Try_the_Live_Demo-4f46e5?style=for-the-badge&logo=data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyNCIgaGVpZ2h0PSIyNCIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJub25lIiBzdHJva2U9IndoaXRlIiBzdHJva2Utd2lkdGg9IjIiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI+PHBvbHlnb24gcG9pbnRzPSI2IDMgMjAgMTIgNiAyMSA2IDMiLz48L3N2Zz4=&logoColor=white" alt="Try the Live Demo" height="36"></a>

Totalmente interativo – UI real, dados simulados, sem necessidade de instalação. Funciona inteiramente no navegador.

</div>

<hr>

<h2 align="center" id="why-drydock">Por que Drydock</h2>

As imagens dos contêineres ficam desatualizadas silenciosamente. Uma imagem base corrige um CVE, um aplicativo corta uma versão, uma tag se move. A menos que você observe cada registro manualmente, seus contêineres em execução ficarão para trás até que algo quebre ou seja explorado.

A maioria das ferramentas força uma compensação. Os atualizadores automáticos (Ouroboros e similares) puxam e reiniciam com pouca visibilidade ou controle e agora não recebem manutenção. Os painéis (Portainer) gerenciam contêineres, mas não foram criados para inteligência de atualização. Drydock é **monitorar primeiro**: ele monitora 27 registros e informa exatamente o que mudou (principal, secundário, patch ou resumo) antes que algo aconteça, e então age apenas quando você permite. E vai além de qualquer um deles. A verificação de vulnerabilidades Trivy/Grype bloqueia atualizações inseguras, o Cosign verifica assinaturas, os backups de imagem pré-atualização são revertidos automaticamente em caso de falha na verificação de integridade, os agentes distribuídos cobrem hosts remotos e 34 integrações de notificação e ação fecham o ciclo. O ciclo de vida completo da atualização, com uma UI web e uma API REST.

<hr>

<h2 align="center" id="features">Recursos</h2>

| | Recurso | Descrição |
| --- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 🔭  | **Detecção que prioriza o monitoramento**  | Observa cada contêiner em execução e classifica cada atualização disponível como principal, secundária, patch ou resumo antes que algo aconteça. Nada muda até que você diga.                                                                                                                                                                                                                                                                                                                                                                |
| 📦  | **27 provedores de registro**              | Docker Hub, GHCR, ECR, ACR, GCR, GAR, GitLab, Quay, Harbor, Artifactory, Nexus e mais 16. Público e privado, em nuvem e auto-hospedado, com TLS e autenticação por registro.                                                                                                                                                                                                                                                                                                                                                                 |
| 🔔  | **34 gatilhos**                            | 28 canais de notificação (Slack, Discord, Telegram, Teams, SMTP, MQTT, ntfy, NATS, AMQP e mais) além de Docker, Docker Compose, Portainer e ações de comando (além de GitHub Dispatch e GitLab Pipeline a partir da v1.9), com modelos por evento/provedor, visualização ao vivo, filtragem de limite e modo em lote.                                                                                                                                                                                                                                                                                                         |
| 🥊  | **Update Bouncer**                         | A verificação de vulnerabilidades Trivy/Grype bloqueia atualizações inseguras antes de serem implantadas, com verificação da assinatura Cosign e geração de SBOM (CycloneDX e SPDX).                                                                                                                                                                                                                                                                                                                                                      |
| ↩️  | **Backup de imagem e reversão automática** | Instantâneos de imagem pré-atualizados com retenção configurável, reversão automática em caso de falha na verificação de integridade e reversão manual com um clique na interface do usuário.                                                                                                                                                                                                                                                                                                                                                                |
| 🪝  | **Ganchos de ciclo de vida**               | Comandos shell pré e pós-atualização por meio de rótulos de contêiner, com tempos limite por gancho e controle de aborto em caso de falha.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 🗂️ | **Atualizações Docker Compose**            | Extraia e recrie serviços do Compose por meio da API Docker Engine com patch de imagem com preservação de YAML.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 🎛️ | **Política por contêiner**                 | As regras de tag Regex e o roteamento de gatilho usam rótulos `dd.*`, e as regras de maturidade e de pular também podem ser definidas com rótulos `dd.updatePolicy.*`; adiar, fixar e janelas de manutenção são armazenados via UI/API ou configuração do inspetor.                                                                                                                                                                                                                                                                                                                                                                |
| 🛰️ | **Agentes distribuídos**                   | Monitore hosts Docker remotos por SSE. Agentes Portwing 0.9.0+ usam Standard HTTP de entrada ou transporte WebSocket Edge de saída; o Drydock 1.6.0-rc.11+ executa no controlador verificações nativas de registro e atualizações Docker individuais ou em lote por qualquer caminho autenticado. O Edge também transporta logs contínuos sem porta de entrada; `DD_EXPERIMENTAL_PORTWING=false` continua sendo a desativação de emergência. |
| 🖥️ | **Painel Web**                             | UI Vue 3 com uma grade de widget personalizável de dependência zero, visualizações responsivas de tabela/cartão, atualizações SSE ao vivo, controles de sino de notificação e detalhes, registros e estatísticas por contêiner.                                                                                                                                                                                                                                                                                                                              |
| 🔗  | **API REST e webhooks**                    | Endpoints autenticados por token para monitoramento de CI/CD e gatilhos de atualização, além de ingestão de webhook de registro assinado para eventos push.                                                                                                                                                                                                                                                                                                                                                                                                  |
| 🔐  | **Autenticação OIDC**                      | Proteja o painel com OpenID Connect (Authelia, Auth0, Authentik). Por padrão, qualquer falha no fluxo de autenticação nega o acesso (fail-closed).                                                                                                                                                                                                                                                                                                                                                                      |
| 📈  | **Métricas Prometheus**                    | Endpoint `/metrics` integrado com bypass de autenticação opcional para pilhas de monitoramento Prometheus e Grafana.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 🌍  | **17 localidades da IU**                   | Sistema de tradução totalmente conectado com inglês completo e 16 localidades mantidas pela comunidade sincronizadas por meio de Crowdin, alternáveis ​​no Config.                                                                                                                                                                                                                                                                                                                                                                                           |
| 🔒  | **ReDoS-Imune Regex**                      | Cada padrão de tag fornecido pelo usuário é compilado via re2js (uma porta RE2 JS pura) para correspondência de tempo linear que não pode ser interrompida por um padrão de retrocesso catastrófico.                                                                                                                                                                                                                                                                                                                                      |

<hr>

<h2 align="center" id="supported-integrations">Integrações suportadas</h2>

### Registros (27)

Docker Hub · GHCR · ECR · ACR · GCR · GAR · GitLab · Quay · LSCR · Harbor · Artifactory · Nexus · Gitea · Forgejo · Codeberg · MAU · TrueForge · Personalizado · DOCR · DHI · IBM Cloud · Oracle Cloud · Alibaba Cloud · Elastic · Linode · Scaleway · ProGet

### Ações (6)

Docker · Docker Compose · Portainer · Command

Novidades da v1.9: GitHub Dispatch · GitLab Pipeline

### Notificações (28)

Apprise · Discord · Google Chat · Gotify · HTTP · IFTTT · Kafka · Matrix · Mattermost · MQTT · MS Teams · NTFY · Pushover · Rocket.Chat · Slack · SMTP · Telegram

Novidades da v1.9: AMQP · Bark · NATS · Opsgenie · PagerDuty · Prowl · Signal · Uptime Kuma · WhatsApp · XMPP · Zulip

### Autenticação

Anônimo (opt-in via `DD_ANONYMOUS_AUTH_CONFIRM=true`) · Básico (nome de usuário + hash de senha) · OIDC (Authelia, Auth0, Authentik). Por padrão, qualquer falha no fluxo de autenticação nega o acesso (fail-closed).

### Update Bouncer

A verificação de vulnerabilidades com tecnologia Trivy ou Grype bloqueia atualizações inseguras antes de serem implantadas. Inclui verificação da assinatura Cosign e geração de SBOM (CycloneDX e SPDX).

<hr>

<h2 align="center" id="feature-comparison">Comparação de recursos</h2>

<details>
<summary><strong>Como o drydock se compara a outras ferramentas de atualização de contêiner?</strong></summary>

> ✅ = suportado &nbsp; ❌ = não suportado &nbsp; ⚠️ = parcial/limitado &nbsp; ? = não confirmado

<h4 align="center">Gerenciadores de atualização</h4>

<table>
<thead>
<tr>
<th width="32%">Recurso</th>
<th width="17%" align="center">drydock</th>
<th width="17%" align="center">WUD</th>
<th width="17%" align="center">Diun</th>
</tr>
</thead>
<tbody>
<tr><td>Mantido ativamente</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Interface web / painel</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Atualização automática de contêineres</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Atualizações do Docker Compose</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Atualizações compatíveis com SemVer</td><td align="center">✅</td><td align="center">✅</td><td align="center">⚠️</td></tr>
<tr><td>Monitoramento de digest</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Filtragem por limite de atualização (major/minor/patch/digest)</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Ordem de atualização com base em dependências</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Watchers de Swarm / Kubernetes / Nomad</td><td align="center">❌</td><td align="center">⚠️</td><td align="center">✅</td></tr>
<tr><td>Fila de aprovações pendentes (v1.8)</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td></tr>
<tr><td>Backup e reversão de imagens</td><td align="center">✅</td><td align="center">⚠️</td><td align="center">❌</td></tr>
<tr><td>Hooks de ciclo de vida (pré/pós)</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Verificação de vulnerabilidades</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td></tr>
<tr><td>Log de auditoria</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td></tr>
<tr><td>RBAC / funções multiusuário</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Autenticação OIDC / SSO</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Canais de gatilho / notificação</td><td align="center">34</td><td align="center">33</td><td align="center">17</td></tr>
<tr><td>MQTT / Home Assistant</td><td align="center">✅</td><td align="center">✅</td><td align="center">⚠️</td></tr>
<tr><td>Provedores de registro</td><td align="center">27</td><td align="center">25</td><td align="center">⚠️</td></tr>
<tr><td>API REST</td><td align="center">✅</td><td align="center">✅</td><td align="center">⚠️</td></tr>
<tr><td>API de webhook para CI/CD</td><td align="center">✅</td><td align="center">⚠️</td><td align="center">❌</td></tr>
<tr><td>Tokens / chaves de API com escopo</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Modo de execução única (executa e encerra)</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Métricas do Prometheus</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Agentes distribuídos (remotos)</td><td align="center">✅</td><td align="center">⚠️</td><td align="center">❌</td></tr>
<tr><td>Agrupamento de contêineres / stacks</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td></tr>
<tr><td>Iniciar/parar/reiniciar/atualizar contêineres</td><td align="center">✅</td><td align="center">⚠️</td><td align="center">❌</td></tr>
<tr><td>Visualizador de logs</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td></tr>
</tbody>
</table>

> O WUD 9.0 a 9.5 (setembro a outubro de 2026) adicionou RBAC com as funções administrador, leitura e escrita e somente leitura, tokens de API pessoais com escopo, SQLite, watchers de Swarm, Kubernetes e Nomad (somente observação, exceto Nomad), um modo de execução única para CI, hooks pre/post e de ciclo de vida com exec, reversão automática em falha de HEALTHCHECK e webhooks de registro autenticados. Marcas parciais: a reversão do WUD desfaz uma atualização que falha no HEALTHCHECK, mas não guarda backup da imagem, seus webhooks são verificações por push do registro e não uma API geral de CI, e seu botão de atualização manual cobre apenas atualizações. O modo de execução única do WUD (`--fail-on-update`) e o comando `scan` do drydock controlam a CI por códigos de saída; o Diun executa uma vez e encerra quando não há agendamento, mas não retorna código de saída baseado em atualizações.

<h4 align="center">Plataformas de gerenciamento</h4>

<table>
<thead>
<tr>
<th width="32%">Recurso</th>
<th width="17%" align="center">drydock</th>
<th width="17%" align="center">Arcane</th>
<th width="17%" align="center">Komodo</th>
<th width="17%" align="center">Dockhand</th>
</tr>
</thead>
<tbody>
<tr><td>Mantido ativamente</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Interface web / painel</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Atualização automática de contêineres</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Atualizações do Docker Compose</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Atualizações compatíveis com SemVer</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td><td align="center">✅</td></tr>
<tr><td>Monitoramento de digest</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Filtragem por limite de atualização (major/minor/patch/digest)</td><td align="center">✅</td><td align="center">❌</td><td align="center">⚠️</td><td align="center">⚠️</td></tr>
<tr><td>Ordem de atualização com base em dependências</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">?</td></tr>
<tr><td>Fila de aprovações pendentes (v1.8)</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td><td align="center">❌</td></tr>
<tr><td>Backup e reversão de imagens</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td><td align="center">❌</td></tr>
<tr><td>Verificação de vulnerabilidades</td><td align="center">✅</td><td align="center">✅</td><td align="center">❌</td><td align="center">✅</td></tr>
<tr><td>Log de auditoria</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">⚠️</td></tr>
<tr><td>RBAC / funções multiusuário</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">⚠️</td></tr>
<tr><td>Autenticação OIDC / SSO</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Canais de gatilho / notificação</td><td align="center">34</td><td align="center">11+</td><td align="center">5</td><td align="center">15+</td></tr>
<tr><td>MQTT / Home Assistant</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td><td align="center">✅</td></tr>
<tr><td>Provedores de registro</td><td align="center">27</td><td align="center">⚠️</td><td align="center">⚠️</td><td align="center">⚠️</td></tr>
<tr><td>Métricas do Prometheus</td><td align="center">✅</td><td align="center">❌</td><td align="center">❌</td><td align="center">✅</td></tr>
<tr><td>Agentes distribuídos (remotos)</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td></tr>
<tr><td>Agrupamento de contêineres / stacks</td><td align="center">✅</td><td align="center">✅</td><td align="center">✅</td><td align="center">?</td></tr>
</tbody>
</table>

> Também comparados: o Dozzle v11 adiciona verificação de atualização por digest, atualização automática em massa e agendada, troca segura e limpeza, mas é antes de tudo um visualizador de logs e não tem coluna aqui. A coluna do Komodo cobre consulta e atualização automática apenas por digest, Swarm, permissões e alertadores.
>
> Compilado a partir da documentação e dos repositórios públicos de cada projeto, 29/08/2026. WUD, Dozzle e Komodo verificados novamente em 22/10/2026.
> Contribuições são bem-vindas se alguma informação for imprecisa.

</details>

<hr>

<h2 align="center" id="migration">Migração</h2>

<details>
<summary><strong>Migrando do WUD (E aí, Docker?)</strong></summary>

Drydock v1.6 não carrega mais variáveis ​​de ambiente `WUD_*` ou rótulos `wud.*` em tempo de execução. Reescreva-os antes de iniciar o serviço atualizado; o estado persistido ainda migra automaticamente. Para reescrever a configuração para a nomenclatura `DD_*` e `dd.*`, execute isto na pasta que contém seus arquivos. O primeiro comando mostra uma prévia e o segundo grava as mudanças. Informe apenas os arquivos que você tem e use o nome real do seu arquivo Compose.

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
<summary><strong>Migrando do Watchtower</strong></summary>

O Drydock pode converter os rótulos do Watchtower que têm equivalente no Drydock. O [guia mostra como visualizar as mudanças no seu arquivo Compose](https://getdrydock.com/docs/guides/migrating-from-watchtower#convert-your-compose-files) com um contêiner descartável. O relatório mostra o que foi convertido. Migre manualmente todas as variáveis `WATCHTOWER_*` e os rótulos sem equivalente no Drydock. Para instalar o Drydock pela primeira vez, siga o [guia de migração do Watchtower](https://getdrydock.com/docs/guides/migrating-from-watchtower).

</details>

<hr>

<h2 align="center" id="roadmap">Roadmap</h2>

<details>
<summary><strong>Temas e destaques da versão</strong></summary>

Esta direção cobre pelo menos os próximos doze meses, até outubro de 2027.
Apenas temas gerais; consulte [CHANGELOG.md](CHANGELOG.md) para detalhes de cada versão.

| Versão                                       | Tema                                          | Destaques                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **v1.3.x** ✅ | Segurança e Estabilidade                      | Varredura Trivy, Update Bouncer, SBOM, 7 novos registros, 4 novos gatilhos, mecanismo regex re2js                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **v1.4.x** ✅ | Modernização e fortalecimento da UI           | Tailwind 4 + componentes personalizados, 6 temas, paleta Cmd/K, OpenAPI 3.1, atualizações YAML nativas de composição, digitalização de slot duplo, proteção OIDC                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **v1.5.0** ✅ | Observabilidade e i18n                        | acionar divisão de taxonomia (`DD_ACTION_*`/`DD_NOTIFICATION_*`), visualizador de log WebSocket, personalização de painel, monitoramento de recursos, caixa de saída de notificação + DLQ, resumo de verificação de segurança, 17 localidades, repetição de ID de último evento SSE, discagem de agente de borda com autenticação Ed25519 (experimental, `DD_EXPERIMENTAL_PORTWING=true`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **v1.5.1** ✅ | Segurança e Manutenção                        | Correção pull-auth GCR/GAR, conclusão de TLS de registro (M-2), endurecimento de injeção env-var de gancho, suporte `DD_SESSION_SECRET__FILE`, redação de credencial de despejo de depuração, verificação de permissão de arquivo secreto, correção de deadlock de portão de maturidade, capacidade de tradução completa da UI + traduções da comunidade, portão de aplicação automática da janela de manutenção, exibição de tempo de atividade do contêiner, versão do software de superfície dividida de coluna Tag/Versão (rótulo OCI, com `dd.inspect.tag.path` gravação dupla + roteamento `dd.inspect.tag.version-only` opcional), correspondência de prefixo de montagem de composição opcional, modelo `${currentReleaseNotes}` var                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **v1.5.2** ✅ | Confiabilidade de políticas e tags fixadas    | Retenção de política de maturidade/pular/suspender segura para recreação, detecção de reconstrução de resumo de tag fixada e insights informativos da mesma família, limpeza de candidato a reversão, prevenção de cascata de reversão, preservação de MAC explícito e comportamento de salto de registro de imagem local                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **v1.6.0** ✅ | Notificações, Política e Liberação Intel      | Modelos de notificação por regra/por acionador com visualização ao vivo, preferências de sino de notificação, sincronização de preferências entre dispositivos, grade de painel personalizada de dependência zero ([#281](https://github.com/CodesWhat/drydock/issues/281)), política de atualização declarativa ([#320](https://github.com/CodesWhat/drydock/issues/320)), contagem regressiva de estabilização de maturidade + visibilidade imediata do candidato + substituição manual ([#406](https://github.com/CodesWhat/drydock/discussions/406)), painel de status de atualização acionável e global Modo de atualização `notify` / `manual` / `auto` ([#325](https://github.com/CodesWhat/drydock/discussions/325)), herança de política de tag de observador/imgset/container mais corrente empilhada → visibilidade de tag fixada mais recente ([#498](https://github.com/CodesWhat/drydock/issues/498)), fonte padronizada de 44px / notas de lançamento / ações de recurso de registro em tabela, cartões e detalhes ([#295](https://github.com/CodesWhat/drydock/discussions/295)), notificações de eventos de status de integridade ([#198](https://github.com/CodesWhat/drydock/discussions/198)), Home Assistant MQTT bidirecional, visualizações responsivas de tabela/lista de cartões, Trivy/Grype/ambas verificações em back-ends de comando ou de Docker-worker fixados, controles de extração/aquecimento de ativos do scanner, desduplicação off-heap Armazenamento SBOM, correção de varredura longa Trivy ([#490](https://github.com/CodesWhat/drydock/issues/490)), avisos de migração de taxonomia de gatilho, remoções de compatibilidade v1.6, higiene de documentos/API e conclusão de migração `/api` → `/api/v1` com um shim de compatibilidade wud-card/página inicial opcional (`DD_COMPAT_WUDCARD`). |
| **v1.7.0** ✅ | Atualizações inteligentes e UX | Ordenação de atualizações com reconhecimento de dependência ([#219](https://github.com/CodesWhat/drydock/discussions/219)), política de atualização por ação ([#511](https://github.com/CodesWhat/drydock/discussions/511)), relógio unificado de maturidade/idade de atualização, links de porta clicáveis, atalhos de teclado, PWA, ajuste de contraste do tema escuro (WCAG 2.2) ([#850](https://github.com/CodesWhat/drydock/issues/850), [#865](https://github.com/CodesWhat/drydock/discussions/865)), remoção de `DD_TRIGGER_*` (fim da janela de descontinuação da v1.5.0), curl removido da imagem |
| **v1.8.0** ✅ | Gestão de frota e configuração ao vivo | **Lançada em 2026-12-07; a v1.8.1 (2026-12-14) é a versão de manutenção com atualizações de segurança de dependências:** SQLite, fila de aprovação, configuração YAML, editores limitados de políticas de observadores/notificações/ações e modelos de resumos de segurança, atualizações paralelas e em massa seletivas ([#232](https://github.com/CodesWhat/drydock/discussions/232)), interface de dependências, inventário e limpeza de imagens, integridade da frota e atualização do inventário, agrupamento por rótulos compartilhável, roteamento por grupo exato apenas para notificações ([#1251](https://github.com/CodesWhat/drydock/pull/1251)), políticas persistentes de grupo com restrições de ações, visualização e editor da política efetiva, ajustes do Drydock sobre configurações de contêiner definidas por rótulos, login TOTP com códigos de recuperação, janelas de manutenção apenas para instalações ([#946](https://github.com/CodesWhat/drydock/discussions/946)), autenticação própria, chaves API com escopo limitado ([#469](https://github.com/CodesWhat/drydock/discussions/469)) e progresso/dispositivos do Home Assistant ([#210](https://github.com/CodesWhat/drydock/discussions/210)). **Pendente:** A configuração ao vivo ampliada precisa de decisões sobre quem controla os ajustes. |
| **v1.9.0** | Profundidade de políticas e ecossistema | **Disponível para testes na v1.9.0-rc.14; GA pendente:** candidatos por tipo de atualização e limites da versão em execução, filtros de inclusão/exclusão do watcher, ator, filtro, exportação e retenção de auditoria, funções viewer, operator e admin para acesso Basic e anônimo, lista de permissões de login OIDC, alertas de estado de contêineres (incluindo agentes e Portwing), rollback sem healthcheck, rejeição de uma linha minor ou major inteira, política de limpeza agendada e por limite, via rápida de segurança, resumo de versão e botões do Home Assistant, triggers de rebuild do GitHub dispatch e GitLab pipeline, provedor de watcher por arquivo, horário silencioso e silenciamentos, imagens criadas localmente monitoradas em relação à sua base upstream, paradas de atualização obrigatórias, RBAC com mapeamento de grupos OIDC. |
| **v1.10** | Em desenvolvimento | Navegador de volumes locais para administradores, `DD_UPDATE_CROSS_HOST_ORDERING=true` |
| **v2.0+** | Expansão da plataforma e muito mais | Observadores Swarm, terminal web, LDAP/AD, Kubernetes (v3.x) |

**Status de versões e atualização:** a v1.8.1 é a versão estável mais recente (GA em 14/12/2026, promovida da v1.8.1-rc.1), equivalente à v1.8.0 mais atualizações de segurança de dependências; a v1.8.0 saiu em 07/12/2026 (da v1.8.0-rc.18). A v1.7.1 é a versão estável de manutenção anterior (GA em 11/11/2026, promovida da v1.7.1-rc.7). A v1.9.0-rc.14 é para testes opcionais, e a documentação 1.7 publicada é mantida separada da documentação 1.9 ativa.

**Compatibilidade:** a v1.7 remove entradas legadas de triggers, o curl e `/api/auth/methods`. A v1.8 altera a identidade das entidades MQTT e a resposta antiga de `/auth/strategies`. `PUT /api/v1/settings` continua disponível durante toda a API v1 e não há data de remoção definida; mude para `PATCH` antes de migrar para a API v2. `/api/auth/status` continua com suporte.

**Rotação do Portwing:** o controlador do Drydock oferece rotação em etapas desde v1.8.0-rc.1. O [guia de compatibilidade publicado do Portwing v1.2.0](https://github.com/CodesWhat/portwing/blob/v1.2.0/COMPATIBILITY.md#controller-assisted-rotation) inclui Portwing v1.x estável, a partir de v1.0, com Drydock v1.8.0-rc.1 ou posterior da linha v1.8. São necessários armazenamento gerenciado de chaves e a configuração e capacidades específicas de cada modo. Um `202` de edge significa aguardando reconexão, não rotação concluída. Para novas inscrições Standard, use a versão mais recente com suporte do Portwing v1.x indicada na [política de segurança](https://github.com/CodesWhat/portwing/security/policy). A correção de inscrição foi publicada pela primeira vez na v1.0.1.

**Requisitos pendentes da comunidade:** Atualizações e reinicializações de dependências entre hosts ([#219](https://github.com/CodesWhat/drydock/discussions/219)) são experimentais na v1.10 (`DD_UPDATE_CROSS_HOST_ORDERING=true`). A maturidade por contagem de versões ([#558](https://github.com/CodesWhat/drydock/discussions/558)) inclui na v1.9.0-rc.14, disponível para testes, a lógica de famílias de versões, uma alternativa opcional por idade e verificação limitada de digests para aliases com versão. A contagem histórica de digests de canais sem versão (`dd.channel.lag`) chegou na v1.9.0-rc.4. A ordenação no mesmo host não atende aos hosts remotos. O monitoramento de imagens criadas localmente em relação à sua base upstream, com triggers de rebuild, está disponível para testes na v1.9.0-rc.14 ([#897](https://github.com/CodesWhat/drydock/discussions/897)). O padrão de digests do processo ([#657](https://github.com/CodesWhat/drydock/discussions/657)) está disponível para testes na v1.9.0-rc.14 por meio de `DD_DEFAULTS_WATCH_DIGEST`; cada agente é configurado separadamente. Estas entradas não prometem datas de lançamento.

Na versão de desenvolvimento da v1.10, a prévia mostra todos os serviços que usam a mesma tag de imagem, inclusive os parados. O Drydock altera a tag uma vez no arquivo de ambiente. Você faz a implantação com o Compose ([#1831](https://github.com/CodesWhat/drydock/discussions/1831)). A lista de contêineres oferece preenchimento automático e filtros removíveis. Campos diferentes são combinados com AND. Os links de filtros atuais continuam funcionando([#1502](https://github.com/CodesWhat/drydock/discussions/1502), [#1999](https://github.com/CodesWhat/drydock/issues/1999)).

</details>

<hr>

<h2 align="center" id="star-history">História da estrela</h2>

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

<h2 align="center" id="built-with">Construído com</h2>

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

Relatos de bugs, correções, documentação e novos provedores de gatilhos são bem-vindos. Abra um PR mesmo que não esteja pronto. O [`CONTRIBUTING.md`](CONTRIBUTING.md) explica a configuração e como os PRs são finalizados. Para ideias e perguntas, inicie uma [discussão](https://github.com/CodesWhat/drydock/discussions).

<h2 align="center" id="community-support">Comunidade e suporte</h2>

Chat em tempo real e suporte antecipado: **[CodesWhat Discord](https://discord.gg/mWHCPJRzSx)**

Bugs e solicitações de recursos concretas vão para o **[GitHub Issues](https://github.com/CodesWhat/drydock/issues)**; perguntas abertas, ideias e demonstrações vão para o **[GitHub Discussions](https://github.com/CodesWhat/drydock/discussions)**; o chat em tempo real acontece no **[CodesWhat Discord](https://discord.gg/mWHCPJRzSx)**.

### Controle de qualidade da comunidade

Obrigado aos usuários que ajudaram a testar os release candidate v1.4.0 e v1.5.0 e relataram bugs:

[@RK62](https://github.com/RK62) &middot; [@flederohr](https://github.com/flederohr) &middot; [@rj10rd](https://github.com/rj10rd) &middot; [@larueli](https://github.com/larueli) &middot; [@Waler](https://github.com/Waler) &middot; [@ElVit](https://github.com/ElVit) &middot; [@begunfx](https://github.com/begunfx) &middot; [@Ra72xx](https://github.com/Ra72xx)

<h2 align="center" id="codeswhat-ecosystem">Parte do ecossistema CodesWhat</h2>

<table>
  <tbody><tr><th>Ferramenta</th><th>Função</th></tr>
  <tr><td><b>drydock</b></td><td>Monitoramento de atualização de contêiner — UI da web e mecanismo de notificação</td></tr>
  <tr><td><a href="https://github.com/CodesWhat/portwing"><b>portwing</b></a></td><td>Agente Docker remoto – acesso seguro em nível de soquete de Drydock ou independente</td></tr>
  <tr><td><a href="https://github.com/CodesWhat/sockguard"><b>sockguard</b></a></td><td>Proxy de soquete Docker – filtro de lista de permissões de negação padrão que protege o soquete</td></tr>
</tbody></table>

Essas três ferramentas são projetadas para serem colocadas em camadas: sockguard filtra o soquete, portwing o expõe remotamente e drydock monitora e atua no estado do contêiner.

Consulte o [COMPATIBILITY.md do portwing](https://github.com/CodesWhat/portwing/blob/main/COMPATIBILITY.md) para obter a matriz de compatibilidade completa entre todas as três ferramentas.

Ferramentas pequenas e afiadas de um desenvolvedor e muitos agentes. Mais em [codeswhat.com](https://codeswhat.com).

---

**[Licença MIT](LICENSE)**

O drydock começou como um fork do WUD (What's Up Docker), com licença MIT e copyright 2019 de Manfred Martin. A atribuição está no arquivo `NOTICE` na raiz do repositório.

<a href="https://github.com/CodesWhat">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/codeswhat-logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/codeswhat-logo-original.svg" />
    <img src="docs/assets/codeswhat-logo-original.svg" alt="CodesWhat" height="28">
  </picture>
</a>

<a href="#drydock">Voltar ao topo</a>

</div>
