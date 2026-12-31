<div align="center">

<p><a href="README.md">English</a> · <a href="README.es.md">Español</a> · <a href="README.pl.md">Polski</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a> · <strong>Português (Brasil)</strong> · <a href="README.tr.md">Türkçe</a></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/whale-logo-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/whale-logo.png" />
  <img src="docs/assets/whale-logo.png" alt="drydock" width="180">
</picture>

<a id="drydock"></a>
<h1>drydock</h1>

**Veja quais dos seus contêineres Docker têm atualizações e o que mudou, e aplique quando quiser.**

<p>
  <a href="https://github.com/CodesWhat/drydock/releases"><img src="https://img.shields.io/github/v/release/CodesWhat/drydock?include_prereleases&label=release" alt="Versão"></a>
  <a href="https://hub.docker.com/r/codeswhat/drydock"><img src="https://img.shields.io/docker/pulls/codeswhat/drydock?logo=docker&logoColor=white&label=Docker+Hub" alt="Downloads no Docker Hub"></a>
  <a href="https://github.com/CodesWhat/drydock/actions/workflows/ci-verify.yml"><img src="https://github.com/CodesWhat/drydock/actions/workflows/ci-verify.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://codecov.io/gh/CodesWhat/drydock"><img src="https://codecov.io/gh/CodesWhat/drydock/graph/badge.svg" alt="Cobertura"></a>
  <a href="https://securityscorecards.dev/viewer/?uri=github.com/CodesWhat/drydock"><img src="https://img.shields.io/ossf-scorecard/github.com/CodesWhat/drydock?label=openssf+scorecard&style=flat" alt="OpenSSF Scorecard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/CodesWhat/drydock" alt="Licença"></a>
</p>

[Site](https://getdrydock.com/) · [Demonstração ao vivo](https://demo.getdrydock.com) · [Documentação](https://getdrydock.com/docs) · [Registro de alterações](CHANGELOG.md) · [Discord](https://discord.gg/mWHCPJRzSx)

<img src="docs/assets/drydock-demo.gif" alt="Drydock detectando e aplicando uma atualização de contêiner" width="880">

</div>

<h2 id="quick-start">Início rápido</h2>

Esta configuração coloca um proxy de soquete entre o Drydock e o Docker, então o Drydock nunca recebe o soquete Docker completo.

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

Gere o hash da senha com a CLI `argon2` e troque cada `$` dele por `$$` antes de colar no arquivo Compose:

```bash
echo -n "yourpassword" | argon2 $(openssl rand -base64 32) -id -m 16 -t 3 -p 4 -l 64 -e
```

Execute `docker compose up -d`, abra `http://localhost:3000` e entre como `admin`.

O [guia de início rápido](https://getdrydock.com/docs/quickstart) também cobre `docker run`, montagem direta do soquete e proxies reversos. Há guias separados para [outros proxies de soquete](https://getdrydock.com/docs/guides/socket-proxy), incluindo o nosso [sockguard](https://github.com/CodesWhat/sockguard), e para [OIDC e acesso anônimo](https://getdrydock.com/docs/configuration/authentications).

> [!WARNING]
> **Vai atualizar?** Primeiro pare o Drydock e faça backup de todo o diretório `/store`. A v1.8 migrou o armazenamento para SQLite, então voltar à v1.7 exige esse backup. Se você vem da 1.5 ou anterior, configure a autenticação antes de atualizar, ou as requisições protegidas da API retornarão `401`. O [`DEPRECATIONS.md`](DEPRECATIONS.md) lista todas as mudanças incompatíveis.

<h2 id="features">Recursos</h2>

- **Avisa antes de mexer em qualquer coisa.** Cada atualização é marcada como major, minor, patch ou digest, e nada muda até você permitir.
- **Atualiza contêineres e stacks do Compose.** Manualmente, automaticamente ou por uma fila de aprovação, na ordem das dependências.
- **Faz rollback.** O Drydock guarda um backup da imagem antiga. Com `dd.rollback.auto=true`, ele restaura esse backup quando a verificação de integridade falha.
- **Bloqueia imagens inseguras.** [Configure um scanner](https://getdrydock.com/docs/configuration/security) e o Grype ou o Trivy analisa a nova imagem primeiro. O Drydock também pode verificar assinaturas do cosign e exportar um SBOM.
- **Segue as suas regras.** Filtre tags por regex, espere até a versão ter alguns dias ou limite as atualizações automáticas a uma janela de manutenção.
- **Monitora suas GPUs.** Lê uso, memória, temperatura e consumo de energia de exporters de GPU NVIDIA e AMD, e pode avisar quando uma GPU esquenta demais ou fica cheia.
- **Cobre hosts remotos.** Os agentes reportam a um único painel, e o [Portwing](https://github.com/CodesWhat/portwing) pode iniciar a conexão de saída, sem precisar de porta de entrada.
- **Encaixa no seu ambiente.** API REST, webhooks, métricas do Prometheus, Home Assistant via MQTT, OIDC, login em duas etapas e uma interface em 17 idiomas.

<p align="center">
  <img src="docs/assets/drydock-dashboard-light.png" alt="Painel no tema claro" width="49%">
  <img src="docs/assets/drydock-dashboard-dark.png" alt="Painel no tema escuro" width="49%">
</p>

<h2 id="supported-integrations">Integrações</h2>

**[27 registros](https://getdrydock.com/docs/configuration/registries):** Docker Hub · GHCR · ECR · ACR · GCR · GAR · GitLab · Quay · LSCR · Harbor · Artifactory · Nexus · Gitea · Forgejo · Codeberg · MAU · TrueForge · Custom · DOCR · DHI · IBM Cloud · Oracle Cloud · Alibaba Cloud · Elastic\* · Linode\* · Scaleway\* · ProGet\*

**[28 canais de notificação](https://getdrydock.com/docs/configuration/triggers):** Apprise · Discord · Google Chat · Gotify · HTTP · IFTTT · Kafka · Matrix · Mattermost · MQTT · MS Teams · NTFY · Pushover · Rocket.Chat · Slack · SMTP · Telegram · AMQP\* · Bark\* · NATS\* · Opsgenie\* · PagerDuty\* · Prowl\* · Signal\* · Uptime Kuma\* · WhatsApp\* · XMPP\* · Zulip\*

**[4 ações de atualização](https://getdrydock.com/docs/configuration/triggers):** Docker · Docker Compose · Portainer · Command

**[2 gatilhos de CI](https://getdrydock.com/docs/configuration/triggers):** GitHub Dispatch\* · GitLab Pipeline\*

\* A partir da v1.9.

<h2 id="feature-comparison">Comparar ou migrar</h2>

- Veja como o Drydock se compara com [WUD](https://getdrydock.com/compare/wud), [Watchtower](https://getdrydock.com/compare/watchtower), [Diun](https://getdrydock.com/compare/diun), [Portainer](https://getdrydock.com/compare/portainer), [Komodo](https://getdrydock.com/compare/komodo), [Arcane](https://getdrydock.com/compare/arcane), [Dockhand](https://getdrydock.com/compare/dockhand) e [outros](https://getdrydock.com/compare).
- **Vindo do WUD:** o Drydock não lê mais as variáveis `WUD_*` nem os labels `wud.*`. [Converta tudo com um único comando](https://getdrydock.com/docs/quickstart#migrating-from-wud) antes de iniciá-lo.
- **Vindo do Watchtower:** [veja uma prévia das mudanças de labels no seu arquivo Compose](https://getdrydock.com/docs/guides/migrating-from-watchtower#convert-your-compose-files).

<h2 id="roadmap">Roadmap</h2>

| Versão | Status | Do que se trata |
| --- | --- | --- |
| **v1.8** | Estável | Armazenamento SQLite, fila de aprovação, `drydock.yml`, políticas de grupo, chaves de API, login em duas etapas |
| **v1.9** | Estável | Contas de usuário e funções, alertas de estado, horário de silêncio, ferramentas de migração do WUD e do Watchtower, mais provedores |
| **v1.10** | Versão candidata | [Criação de imagens](https://github.com/CodesWhat/drydock/discussions/1460), navegador de volumes, grafo de rede, monitoramento de GPU, [dependências entre hosts](https://github.com/CodesWhat/drydock/discussions/219), [tags do Compose em arquivos env](https://github.com/CodesWhat/drydock/discussions/1831), [filtros de busca de contêineres](https://github.com/CodesWhat/drydock/discussions/1502) |
| **v1.11** | Em desenvolvimento | [Atualizar uma versão principal por vez](https://github.com/CodesWhat/drydock/issues/1496), verificações de integridade do Compose e recuperação após reversão. Buscas salvas, alertas de CPU e memória, prazos distintos para correções e versões menores e maiores |
| **v2.0+** | Planejado | Watchers para Swarm e Kubernetes, terminal web, LDAP/AD |

Este roadmap cobre o próximo ano, até outubro de 2027. Todas as versões estão no [`CHANGELOG.md`](CHANGELOG.md) e na [página de releases](https://github.com/CodesWhat/drydock/releases).

<h2 id="contributing">Contribuir</h2>

Relatos de bugs, correções, documentação e novos provedores de gatilhos são bem-vindos. Abra um PR mesmo que ainda esteja cru. O [`CONTRIBUTING.md`](CONTRIBUTING.md) explica a configuração e como os PRs são finalizados.

<h2 id="community-support">Comunidade e suporte</h2>

Relate bugs nas [issues](https://github.com/CodesWhat/drydock/issues), leve perguntas e ideias para as [discussões](https://github.com/CodesWhat/drydock/discussions) ou converse no [Discord](https://discord.gg/mWHCPJRzSx). Relate problemas de segurança conforme o [`SECURITY.md`](SECURITY.md). As políticas do projeto estão em [`GOVERNANCE.md`](GOVERNANCE.md), [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) e [`SECURITY-ASSURANCE.md`](SECURITY-ASSURANCE.md).

Obrigado a [@RK62](https://github.com/RK62), [@flederohr](https://github.com/flederohr), [@rj10rd](https://github.com/rj10rd), [@larueli](https://github.com/larueli), [@Waler](https://github.com/Waler), [@ElVit](https://github.com/ElVit), [@begunfx](https://github.com/begunfx) e [@Ra72xx](https://github.com/Ra72xx) por testarem as versões candidatas.

<div align="center">
  <a href="https://www.star-history.com/?repos=CodesWhat%2Fdrydock&type=timeline&legend=top-left">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&theme=dark&legend=top-left" />
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&legend=top-left" />
      <img alt="Histórico de estrelas do CodesWhat/drydock" src="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&legend=top-left" width="600" />
    </picture>
  </a>
</div>

<h2 id="license">Licença</h2>

[MIT](LICENSE). O Drydock começou como um fork do WUD (What's Up Docker), copyright 2019 Manfred Martin, também MIT. A atribuição está no arquivo `NOTICE`. Feito por [CodesWhat](https://codeswhat.com).
