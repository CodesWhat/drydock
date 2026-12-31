<div align="center">

<p><a href="README.md">English</a> · <a href="README.es.md">Español</a> · <a href="README.pl.md">Polski</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <strong>Türkçe</strong></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/whale-logo-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/whale-logo.png" />
  <img src="docs/assets/whale-logo.png" alt="drydock" width="180">
</picture>

<a id="drydock"></a>
<h1>drydock</h1>

**Hangi Docker konteynerlerinizin güncellemesi olduğunu ve nelerin değiştiğini görün, hazır olduğunuzda uygulayın.**

<p>
  <a href="https://github.com/CodesWhat/drydock/releases"><img src="https://img.shields.io/github/v/release/CodesWhat/drydock?include_prereleases&label=release" alt="Sürüm"></a>
  <a href="https://hub.docker.com/r/codeswhat/drydock"><img src="https://img.shields.io/docker/pulls/codeswhat/drydock?logo=docker&logoColor=white&label=Docker+Hub" alt="Docker Hub indirmeleri"></a>
  <a href="https://github.com/CodesWhat/drydock/actions/workflows/ci-verify.yml"><img src="https://github.com/CodesWhat/drydock/actions/workflows/ci-verify.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://codecov.io/gh/CodesWhat/drydock"><img src="https://codecov.io/gh/CodesWhat/drydock/graph/badge.svg" alt="Kapsam"></a>
  <a href="https://securityscorecards.dev/viewer/?uri=github.com/CodesWhat/drydock"><img src="https://img.shields.io/ossf-scorecard/github.com/CodesWhat/drydock?label=openssf+scorecard&style=flat" alt="OpenSSF Scorecard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/CodesWhat/drydock" alt="Lisans"></a>
</p>

[Web sitesi](https://getdrydock.com/) · [Canlı demo](https://demo.getdrydock.com) · [Belgeler](https://getdrydock.com/docs) · [Değişiklik günlüğü](CHANGELOG.md) · [Discord](https://discord.gg/mWHCPJRzSx)

<img src="docs/assets/drydock-demo.gif" alt="Drydock bir konteyner güncellemesini algılayıp uygularken" width="880">

</div>

<h2 id="quick-start">Hızlı başlangıç</h2>

Bu kurulum Drydock ile Docker arasına bir soket vekili koyar. Böylece Drydock, Docker soketine hiçbir zaman tam erişim elde etmez.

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

Parola karmasını `argon2` CLI ile oluşturun ve Compose dosyasına yapıştırmadan önce içindeki her `$` işaretini `$$` olarak değiştirin:

```bash
echo -n "yourpassword" | argon2 $(openssl rand -base64 32) -id -m 16 -t 3 -p 4 -l 64 -e
```

`docker compose up -d` komutunu çalıştırın, `http://localhost:3000` adresini açın ve `admin` olarak oturum açın.

[Hızlı başlangıç rehberi](https://getdrydock.com/docs/quickstart) `docker run`, doğrudan soket bağlama ve ters vekil sunucuları da anlatır. Kendi [sockguard](https://github.com/CodesWhat/sockguard) aracımız dahil [diğer soket vekilleri](https://getdrydock.com/docs/guides/socket-proxy) ile [OIDC ve anonim erişim](https://getdrydock.com/docs/configuration/authentications) için ayrı rehberler vardır.

> [!WARNING]
> **Yükseltme mi yapıyorsunuz?** Önce Drydock'u durdurun ve `/store` dizininin tamamını yedekleyin. v1.8 veri deposunu SQLite'a taşıdı, bu yüzden v1.7'ye dönmek için bu yedek gerekir. 1.5 veya daha eski bir sürümden geliyorsanız yükseltmeden önce kimlik doğrulamayı ayarlayın, yoksa korumalı API istekleri `401` döndürür. Geriye dönük uyumluluğu bozan tüm değişiklikler [`DEPRECATIONS.md`](DEPRECATIONS.md) dosyasındadır.

<h2 id="features">Özellikler</h2>

- **Dokunmadan önce haber verir.** Her güncelleme major, minor, patch veya digest olarak işaretlenir ve siz izin vermeden hiçbir şey değişmez.
- **Konteynerleri ve Compose yığınlarını günceller.** Elle, otomatik olarak veya onay kuyruğu üzerinden, bağımlılık sırasına göre.
- **Geri alır.** Eski imajın yedeğini tutar. `dd.rollback.auto=true` ayarlıysa, sağlık kontrolü başarısız olduğunda bu yedeği geri yükler.
- **Güvensiz imajları engeller.** [Bir tarayıcı kurduğunuzda](https://getdrydock.com/docs/configuration/security) Grype veya Trivy yeni imajı önce tarar. Drydock cosign imzalarını da doğrulayabilir ve SBOM dışa aktarabilir.
- **Kurallarınıza uyar.** Etiketleri regex ile filtreleyin, bir sürümün üzerinden birkaç gün geçmesini bekleyin veya otomatik güncellemeleri bir bakım penceresiyle sınırlayın.
- **GPU’larınızı izler.** NVIDIA ve AMD GPU exporter’larından kullanım, bellek, sıcaklık ve güç değerlerini okur, bir GPU ısındığında veya dolduğunda sizi uyarabilir.
- **Uzak ana makineleri kapsar.** Ajanlar tek bir panoya rapor verir. [Portwing](https://github.com/CodesWhat/portwing) bağlantıyı dışarıya doğru kurabildiği için gelen bağlantı portu gerekmez.
- **Ortamınıza uyar.** REST API, webhook'lar, Prometheus metrikleri, MQTT üzerinden Home Assistant, OIDC, iki faktörlü oturum açma ve 17 dilde arayüz.

<p align="center">
  <img src="docs/assets/drydock-dashboard-light.png" alt="Açık temada pano" width="49%">
  <img src="docs/assets/drydock-dashboard-dark.png" alt="Koyu temada pano" width="49%">
</p>

<h2 id="supported-integrations">Entegrasyonlar</h2>

**[27 kayıt defteri](https://getdrydock.com/docs/configuration/registries):** Docker Hub · GHCR · ECR · ACR · GCR · GAR · GitLab · Quay · LSCR · Harbor · Artifactory · Nexus · Gitea · Forgejo · Codeberg · MAU · TrueForge · Custom · DOCR · DHI · IBM Cloud · Oracle Cloud · Alibaba Cloud · Elastic\* · Linode\* · Scaleway\* · ProGet\*

**[28 bildirim kanalı](https://getdrydock.com/docs/configuration/triggers):** Apprise · Discord · Google Chat · Gotify · HTTP · IFTTT · Kafka · Matrix · Mattermost · MQTT · MS Teams · NTFY · Pushover · Rocket.Chat · Slack · SMTP · Telegram · AMQP\* · Bark\* · NATS\* · Opsgenie\* · PagerDuty\* · Prowl\* · Signal\* · Uptime Kuma\* · WhatsApp\* · XMPP\* · Zulip\*

**[4 güncelleme eylemi](https://getdrydock.com/docs/configuration/triggers):** Docker · Docker Compose · Portainer · Command

**[2 CI tetikleyicisi](https://getdrydock.com/docs/configuration/triggers):** GitHub Dispatch\* · GitLab Pipeline\*

\* v1.9 sürümünden itibaren.

<h2 id="feature-comparison">Karşılaştırma ve geçiş</h2>

- Drydock'u [WUD](https://getdrydock.com/compare/wud), [Watchtower](https://getdrydock.com/compare/watchtower), [Diun](https://getdrydock.com/compare/diun), [Portainer](https://getdrydock.com/compare/portainer), [Komodo](https://getdrydock.com/compare/komodo), [Arcane](https://getdrydock.com/compare/arcane), [Dockhand](https://getdrydock.com/compare/dockhand) ve [diğerleri](https://getdrydock.com/compare) ile karşılaştırın.
- **WUD'dan geçiş:** Drydock artık `WUD_*` değişkenlerini ve `wud.*` etiketlerini okumuyor. Başlatmadan önce [bunları tek komutla dönüştürün](https://getdrydock.com/docs/quickstart#migrating-from-wud).
- **Watchtower'dan geçiş:** [etiket değişikliklerini Compose dosyanız üzerinde önizleyin](https://getdrydock.com/docs/guides/migrating-from-watchtower#convert-your-compose-files).

<h2 id="roadmap">Yol haritası</h2>

| Sürüm | Durum | İçerik |
| --- | --- | --- |
| **v1.8** | Kararlı | SQLite veri deposu, onay kuyruğu, `drydock.yml`, grup politikaları, API anahtarları, iki faktörlü oturum açma |
| **v1.9** | Kararlı | Kullanıcı hesapları ve roller, durum uyarıları, sessiz saatler, WUD ve Watchtower geçiş araçları, daha fazla sağlayıcı |
| **v1.10** | Sürüm adayı | [İmaj oluşturma](https://github.com/CodesWhat/drydock/discussions/1460), birim tarayıcısı, ağ grafiği, GPU izleme, [ana makineler arası bağımlılıklar](https://github.com/CodesWhat/drydock/discussions/219), [env dosyalarındaki Compose etiketleri](https://github.com/CodesWhat/drydock/discussions/1831), [konteyner arama filtreleri](https://github.com/CodesWhat/drydock/discussions/1502) |
| **v1.11** | Geliştiriliyor | [Her seferinde bir ana sürüm yükseltme](https://github.com/CodesWhat/drydock/issues/1496), Compose sağlık kontrolleri ve geri alma sonrası kurtarma. Kayıtlı aramalar, işlemci ve bellek uyarıları, yama, küçük ve büyük sürümler için ayrı bekleme süreleri |
| **v2.0+** | Planlanıyor | Swarm ve Kubernetes izleyicileri, web terminali, LDAP/AD |

Bu yol haritası Ekim 2027'ye kadar olan önümüzdeki bir yılı kapsar. Tüm sürümler [`CHANGELOG.md`](CHANGELOG.md) dosyasında ve [sürümler sayfasında](https://github.com/CodesWhat/drydock/releases) yer alır.

<h2 id="contributing">Katkıda bulunma</h2>

Hata bildirimleri, düzeltmeler, belgeler ve yeni tetikleyici sağlayıcıları memnuniyetle karşılanır. Taslak halinde bile olsa bir PR açın. Kurulum ve PR'ların nasıl tamamlandığı [`CONTRIBUTING.md`](CONTRIBUTING.md) dosyasında anlatılır.

<h2 id="community-support">Topluluk ve destek</h2>

Hataları [issues](https://github.com/CodesWhat/drydock/issues) bölümünde bildirin, soru ve fikirlerinizi [tartışmalara](https://github.com/CodesWhat/drydock/discussions) getirin veya [Discord](https://discord.gg/mWHCPJRzSx) üzerinden sohbet edin. Güvenlik sorunlarını [`SECURITY.md`](SECURITY.md) dosyasında anlatıldığı şekilde bildirin. Proje politikaları [`GOVERNANCE.md`](GOVERNANCE.md), [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) ve [`SECURITY-ASSURANCE.md`](SECURITY-ASSURANCE.md) dosyalarındadır.

Sürüm adaylarını test ettikleri için [@RK62](https://github.com/RK62), [@flederohr](https://github.com/flederohr), [@rj10rd](https://github.com/rj10rd), [@larueli](https://github.com/larueli), [@Waler](https://github.com/Waler), [@ElVit](https://github.com/ElVit), [@begunfx](https://github.com/begunfx) ve [@Ra72xx](https://github.com/Ra72xx) kullanıcılarına teşekkürler.

<div align="center">
  <a href="https://www.star-history.com/?repos=CodesWhat%2Fdrydock&type=timeline&legend=top-left">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&theme=dark&legend=top-left" />
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&legend=top-left" />
      <img alt="CodesWhat/drydock yıldız geçmişi" src="https://api.star-history.com/chart?repos=CodesWhat/drydock&type=timeline&legend=top-left" width="600" />
    </picture>
  </a>
</div>

<h2 id="license">Lisans</h2>

[MIT](LICENSE). Drydock, WUD'un (What's Up Docker) bir fork'u olarak başladı. WUD da MIT lisanslıdır, telif hakkı 2019 Manfred Martin'e aittir. Atıf bilgisi `NOTICE` dosyasındadır. [CodesWhat](https://codeswhat.com) tarafından geliştirilmektedir.
