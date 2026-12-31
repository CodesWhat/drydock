<div align="center">

<p><a href="README.md">English</a> · <a href="README.es.md">Español</a> · <a href="README.pl.md">Polski</a> · <strong>简体中文</strong> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.tr.md">Türkçe</a></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/whale-logo-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/whale-logo.png" />
  <img src="docs/assets/whale-logo.png" alt="drydock" width="180">
</picture>

<a id="drydock"></a>
<h1>drydock</h1>

**查看哪些 Docker 容器有更新、改了什么，准备好后再应用。**

<p>
  <a href="https://github.com/CodesWhat/drydock/releases"><img src="https://img.shields.io/github/v/release/CodesWhat/drydock?include_prereleases&label=release" alt="发布版本"></a>
  <a href="https://hub.docker.com/r/codeswhat/drydock"><img src="https://img.shields.io/docker/pulls/codeswhat/drydock?logo=docker&logoColor=white&label=Docker+Hub" alt="Docker Hub 拉取次数"></a>
  <a href="https://github.com/CodesWhat/drydock/actions/workflows/ci-verify.yml"><img src="https://github.com/CodesWhat/drydock/actions/workflows/ci-verify.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://codecov.io/gh/CodesWhat/drydock"><img src="https://codecov.io/gh/CodesWhat/drydock/graph/badge.svg" alt="测试覆盖率"></a>
  <a href="https://securityscorecards.dev/viewer/?uri=github.com/CodesWhat/drydock"><img src="https://img.shields.io/ossf-scorecard/github.com/CodesWhat/drydock?label=openssf+scorecard&style=flat" alt="OpenSSF Scorecard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/CodesWhat/drydock" alt="许可证"></a>
</p>

[网站](https://getdrydock.com/) · [在线演示](https://demo.getdrydock.com) · [文档](https://getdrydock.com/docs) · [更新日志](CHANGELOG.md) · [Discord](https://discord.gg/mWHCPJRzSx)

<img src="docs/assets/drydock-demo.gif" alt="Drydock 检测并应用一个容器更新" width="880">

</div>

<h2 id="quick-start">快速入门</h2>

此配置在 Drydock 和 Docker 之间放置一个套接字代理，因此 Drydock 永远拿不到完整的 Docker 套接字。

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

用 `argon2` CLI 生成密码哈希，粘贴到 Compose 文件之前，把其中的每个 `$` 都改成 `$$`：

```bash
echo -n "yourpassword" | argon2 $(openssl rand -base64 32) -id -m 16 -t 3 -p 4 -l 64 -e
```

运行 `docker compose up -d`，打开 `http://localhost:3000` 并以 `admin` 身份登录。

[快速入门指南](https://getdrydock.com/docs/quickstart)还介绍了 `docker run`、直接挂载套接字和反向代理。另有单独的指南介绍[其他套接字代理](https://getdrydock.com/docs/guides/socket-proxy)（包括我们自己的 [sockguard](https://github.com/CodesWhat/sockguard)），以及 [OIDC 和匿名访问](https://getdrydock.com/docs/configuration/authentications)。

> [!WARNING]
> **要升级？** 请先停止 Drydock，并备份整个 `/store` 目录。v1.8 将数据存储迁移到了 SQLite，因此回退到 v1.7 需要这份备份。如果从 1.5 或更早版本升级，请在升级前设置好身份验证，否则受保护的 API 请求会返回 `401`。所有破坏性变更都列在 [`DEPRECATIONS.md`](DEPRECATIONS.md) 中。

<h2 id="features">功能</h2>

- **动手之前先告诉你**。每个更新都会标记为 major、minor、patch 或 digest，在你允许之前不会做任何改动。
- **更新容器和 Compose 堆栈**。可以手动、自动或通过审批队列执行，并按依赖顺序进行。
- **支持回滚**。它会保留旧镜像的备份。设置 `dd.rollback.auto=true` 后，健康检查失败时会恢复该备份。
- **拦截不安全的镜像**。[配置扫描器](https://getdrydock.com/docs/configuration/security)后，Grype 或 Trivy 会先扫描新镜像。它还可以验证 cosign 签名并导出 SBOM。
- **遵循你的规则**。用正则表达式过滤标签，等版本发布几天后再更新，或将自动更新限制在维护窗口内。
- **监控 GPU**。从 NVIDIA 和 AMD 的 GPU exporter 读取使用率、显存、温度和功耗，并可在 GPU 过热或占满时提醒你。
- **覆盖远程主机**。各个 Agent 向同一个仪表板上报，[Portwing](https://github.com/CodesWhat/portwing) 可以主动向外连接，因此无需开放入站端口。
- **适配你的环境**。REST API、webhook、Prometheus 指标、基于 MQTT 的 Home Assistant、OIDC、双因素登录，以及支持 17 种语言的界面。

<p align="center">
  <img src="docs/assets/drydock-dashboard-light.png" alt="浅色主题下的仪表板" width="49%">
  <img src="docs/assets/drydock-dashboard-dark.png" alt="深色主题下的仪表板" width="49%">
</p>

<h2 id="supported-integrations">集成</h2>

**[27 个镜像仓库](https://getdrydock.com/docs/configuration/registries)**：Docker Hub · GHCR · ECR · ACR · GCR · GAR · GitLab · Quay · LSCR · Harbor · Artifactory · Nexus · Gitea · Forgejo · Codeberg · MAU · TrueForge · Custom · DOCR · DHI · IBM Cloud · Oracle Cloud · Alibaba Cloud · Elastic\* · Linode\* · Scaleway\* · ProGet\*

**[28 个通知渠道](https://getdrydock.com/docs/configuration/triggers)**：Apprise · Discord · Google Chat · Gotify · HTTP · IFTTT · Kafka · Matrix · Mattermost · MQTT · MS Teams · NTFY · Pushover · Rocket.Chat · Slack · SMTP · Telegram · AMQP\* · Bark\* · NATS\* · Opsgenie\* · PagerDuty\* · Prowl\* · Signal\* · Uptime Kuma\* · WhatsApp\* · XMPP\* · Zulip\*

**[4 种更新操作](https://getdrydock.com/docs/configuration/triggers)**：Docker · Docker Compose · Portainer · Command

**[2 种 CI 触发器](https://getdrydock.com/docs/configuration/triggers)**：GitHub Dispatch\* · GitLab Pipeline\*

\* 自 v1.9 起提供。

<h2 id="feature-comparison">对比或切换</h2>

- 查看 Drydock 与 [WUD](https://getdrydock.com/compare/wud)、[Watchtower](https://getdrydock.com/compare/watchtower)、[Diun](https://getdrydock.com/compare/diun)、[Portainer](https://getdrydock.com/compare/portainer)、[Komodo](https://getdrydock.com/compare/komodo)、[Arcane](https://getdrydock.com/compare/arcane)、[Dockhand](https://getdrydock.com/compare/dockhand) 以及[其他工具](https://getdrydock.com/compare)的对比。
- **从 WUD 切换**：Drydock 不再读取 `WUD_*` 变量和 `wud.*` 标签。启动之前，请[用一条命令完成转换](https://getdrydock.com/docs/quickstart#migrating-from-wud)。
- **从 Watchtower 切换**：[针对你的 Compose 文件预览标签改动](https://getdrydock.com/docs/guides/migrating-from-watchtower#convert-your-compose-files)。

<h2 id="roadmap">路线图</h2>

| 版本 | 状态 | 主要内容 |
| --- | --- | --- |
| **v1.8** | 稳定版 | SQLite 存储、审批队列、`drydock.yml`、分组策略、API 密钥、双因素登录 |
| **v1.9** | 稳定版 | 用户账户与角色、状态告警、静默时段、WUD 和 Watchtower 迁移工具、更多提供程序 |
| **v1.10** | 候选版本 | [构建镜像](https://github.com/CodesWhat/drydock/discussions/1460)、卷浏览器、网络拓扑图、GPU 监控、[跨主机依赖](https://github.com/CodesWhat/drydock/discussions/219)、[env 文件中的 Compose 标签](https://github.com/CodesWhat/drydock/discussions/1831)、[容器搜索过滤器](https://github.com/CodesWhat/drydock/discussions/1502) |
| **v1.11** | 开发中 | [每次只升级一个主版本](https://github.com/CodesWhat/drydock/issues/1496)、Compose 健康检查和回滚恢复。保存搜索条件、CPU 和内存告警、分别设置补丁版本、次版本和主版本的更新等待时间 |
| **v2.0+** | 规划中 | Swarm 和 Kubernetes 监视器、Web 终端、LDAP/AD |

本路线图涵盖未来一年，至 2027 年 10 月。所有版本记录见 [`CHANGELOG.md`](CHANGELOG.md) 和[发布页面](https://github.com/CodesWhat/drydock/releases)。

<h2 id="contributing">参与贡献</h2>

欢迎提交错误报告、修复、文档和新的触发器提供程序。即使还很粗糙，也可以先开一个 PR。[`CONTRIBUTING.md`](CONTRIBUTING.md) 说明了环境搭建方法以及 PR 如何收尾。

<h2 id="community-support">社区与支持</h2>

请在 [issues](https://github.com/CodesWhat/drydock/issues) 中报告错误，在 [discussions](https://github.com/CodesWhat/drydock/discussions) 中提问和交流想法，或到 [Discord](https://discord.gg/mWHCPJRzSx) 聊天。安全问题请按照 [`SECURITY.md`](SECURITY.md) 报告。项目政策见 [`GOVERNANCE.md`](GOVERNANCE.md)、[`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) 和 [`SECURITY-ASSURANCE.md`](SECURITY-ASSURANCE.md)。

感谢 [@RK62](https://github.com/RK62)、[@flederohr](https://github.com/flederohr)、[@rj10rd](https://github.com/rj10rd)、[@larueli](https://github.com/larueli)、[@Waler](https://github.com/Waler)、[@ElVit](https://github.com/ElVit)、[@begunfx](https://github.com/begunfx) 和 [@Ra72xx](https://github.com/Ra72xx) 测试候选版本。

<div align="center">
  <a href="https://www.star-history.com/?repos=CodesWhat%2Fdrydock&type=timeline&legend=top-left">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&theme=dark&legend=top-left" />
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&legend=top-left" />
      <img alt="CodesWhat/drydock 的 Star 历史" src="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&legend=top-left" width="600" />
    </picture>
  </a>
</div>

<h2 id="license">许可证</h2>

[MIT](LICENSE)。Drydock 最初是 WUD（What's Up Docker）的分支，版权归 Manfred Martin 所有（2019 年），同样采用 MIT 许可证。署名信息见 `NOTICE` 文件。由 [CodesWhat](https://codeswhat.com) 开发。
