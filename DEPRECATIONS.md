# Deprecations

Active deprecations and their removal timeline. Each entry includes the version it was deprecated, the version it will be removed, and migration guidance.

Entries marked v1.8.0 first appear in v1.8.0-rc.1. The current test candidate is v1.9.0-rc.6; v1.7.1 is the latest stable release (GA 2026-11-11), and entries marked v1.7.0 or earlier have shipped in it. v1.8.0 GA and v1.9.0 GA are not released.

**API versioning policy:** `/api/v1` is the frozen, canonical API contract. Breaking response-shape changes are never made to `/api/v1` — they only ever land as a new `/api/v2`. The unversioned `/api` alias is removed in v1.6.0. Two kinds of endpoint used to keep responding at `/api/*` after that removal, both because they were registered directly on the app rather than through the removed alias router: the flag-gated wud-card compatibility endpoints (see the Unversioned `/api/*` path entry below), and the standalone auth aliases `GET /api/auth/methods` and `GET /api/auth/status`. `GET /api/auth/methods` was removed on its own v1.7.0 schedule (see Removed compatibility behaviors below) and now falls through to the same tombstone as the rest of the unversioned surface; `GET /api/auth/status` remains, with no removal scheduled (see its entry below).

## Active

### PUT /api/v1/settings

| | |
| --- | --- |
| **Deprecated in** | v1.4.0 |
| **Removal** | Deferred to API v2 — `/api/v1` is frozen, so the method cannot be dropped from it; the `Sunset` header advertises 2027-01-01 as the earliest retirement instant |
| **Affects** | API consumers using `PUT /api/v1/settings` |

`PUT /api/v1/settings` is a compatibility alias for `PATCH /api/v1/settings`. Use `PATCH` for partial settings updates. An earlier revision of this entry scheduled the removal for v1.6.0; that predated the API versioning policy freezing `/api/v1`, under which removing a method from the versioned surface is a breaking change reserved for `/api/v2`.

The unversioned `/api/settings` path is not a working alias for this endpoint. Like the rest of the unversioned surface it returns `410 Gone` (see the Unversioned `/api/*` path entry below); settings is not one of the four wud-card compatibility endpoints exempted from that tombstone.

**Migration:** Replace `PUT /api/v1/settings` calls with `PATCH /api/v1/settings`.

---

### `/api/v1/triggers` (combined trigger routes)

| | |
| --- | --- |
| **Deprecated in** | v1.7.1 |
| **Removal** | No earlier than v1.9.0 (`/api/v1` is frozen, so the removal itself waits for API v2 unless the maintainers schedule it sooner) |
| **Affects** | API clients calling `GET /api/v1/triggers`, `GET /api/v1/triggers/{type}/{name}[/{agent}]` or `POST /api/v1/triggers/{type}/{name}[/{agent}]` |

The `DD_ACTION_*` / `DD_NOTIFICATION_*` split now has matching API routes: `/api/v1/actions` for action triggers (`docker`, `dockercompose`, `portainer`, `command`) and `/api/v1/notification-triggers` for notification triggers. `/api/v1/notifications` could not be reused because it is already the notification rules collection. Both new routes accept the same methods, auth and response shapes as `/api/v1/triggers`, filtered by category; a trigger of the other category returns 404. The old routes keep working, add `Deprecation: true` and `Link: <successor>; rel="successor-version"` headers, and log a one-time warning per process. The agent-local `/api/triggers` routes used for controller-to-agent calls are not affected.

**Migration:** Call `/api/v1/actions` for `docker`, `dockercompose`, `portainer` and `command` triggers and `/api/v1/notification-triggers` for everything else. Paths after the prefix are unchanged.

---

## Removed compatibility behaviors

### Bundled Trivy and cosign binaries in the Docker image

| | |
| --- | --- |
| **Deprecated in** | v1.8.0 |
| **Removed in** | v1.8.0 |
| **Affects** | Installs with `DD_SECURITY_SCANNER=trivy` or `both` that relied on the `trivy` binary in the image, and installs with `DD_SECURITY_VERIFY_SIGNATURES=true` that relied on the `cosign` binary |

Through v1.7.x the image carried a vendored `trivy` binary (`/usr/local/bin/trivy`) and an Alpine `cosign` package. Both were Go binaries whose module graphs produced vulnerability findings Drydock could not patch independently, so the image Grype gate ignored them by location and never covered them. v1.8.0 removes both from the image. Trivy is now supported through a worker or a remote server only, and cosign, Grype and Syft run from pinned worker images.

`DD_SECURITY_BACKEND` has a new default, `auto`. For each provider it runs a local command when `DD_SECURITY_<PROVIDER>_COMMAND` is set or the binary is on `PATH`, and a hardened, digest-pinned Docker worker otherwise. `command`, `docker` and `remote` keep their explicit meanings. `remote` stays Trivy-only.

- **`DD_SECURITY_SCANNER=trivy` or `both` without a Trivy binary** keeps scanning through the pinned Trivy worker. Drydock logs one `WARN` per process naming the change and counts it in the deprecation banner and in `dd_legacy_input_total{source="env"}`.
- **If Docker denies creating or attaching the worker** (for example a socket proxy that blocks container creation), the scan fails with an error naming the three setups that work: `DD_SECURITY_SCANNER=grype` (recommended), `DD_SECURITY_BACKEND=remote` with `DD_SECURITY_TRIVY_SERVER`, or a binary you mount and point `DD_SECURITY_TRIVY_COMMAND` at.
- **`DD_SECURITY_TRIVY_COMMAND` pointing at a mounted binary, and `DD_SECURITY_BACKEND=remote`, keep working unchanged.**
- **cosign** now runs in a worker by default with the same hardening as the scanner workers (read-only root filesystem, all capabilities dropped, no Docker socket, environment allowlist). `DD_SECURITY_COSIGN_COMMAND` is still honored and keeps cosign local. A `DD_SECURITY_COSIGN_KEY` file is read by Drydock and passed to the worker by value.
- **The release SBOM** is generated with Syft instead of Trivy. The SPDX 2.3 format is unchanged.

**Migration:** Set `DD_SECURITY_SCANNER=grype`. Trivy is marked "supported via worker/remote only": keep `trivy` if you run a Trivy server (`DD_SECURITY_BACKEND=remote`) or mount your own binary. Make sure Drydock has a Docker API connection that can create containers (`DD_SECURITY_DOCKER_SOCKET`, or `DD_SECURITY_DOCKER_HOST` and `DD_SECURITY_DOCKER_PORT` for a socket proxy). See [Update Bouncer](https://getdrydock.com/docs/configuration/security#execution-backends).

---

### `curl` in Docker image

| | |
| --- | --- |
| **Deprecated in** | v1.5.0 |
| **Removed in** | v1.7.0 |
| **Affects** | Custom `healthcheck:` overrides in compose files that used `curl` |

The official Docker image kept `curl` available in v1.5.x and v1.6.x for backward compatibility with custom healthcheck overrides. The default built-in `HEALTHCHECK` has used the lightweight static binary (`/bin/healthcheck`) instead since v1.5.0. v1.7.0 removes `curl` from the image entirely; a container whose own `HEALTHCHECK` override still shells out to `curl` now fails, and drydock logs a startup warning naming the container when it detects the override.

**Migration:** Switch custom healthcheck overrides to `test: /bin/healthcheck $${DD_SERVER_PORT:-3000}` (the doubled `$` is compose escaping, so the variable is expanded inside the container instead of from the host environment before the container starts), or drop the override to use the built-in image healthcheck. See [Monitoring](https://getdrydock.com/docs/monitoring).

---

### Legacy trigger prefix inputs (`DD_TRIGGER_*`, `dd.trigger.*`)

| | |
| --- | --- |
| **Deprecated in** | v1.5.0 |
| **Removed in** | v1.7.0 |
| **Affects** | Trigger configs using `DD_TRIGGER_*` env vars and container labels `dd.trigger.include` / `dd.trigger.exclude` |

`DD_TRIGGER_*` and `dd.trigger.*` were accepted as compatibility aliases while the trigger taxonomy moved to action/notification prefixes, and were logged at `error` level throughout v1.6.0 as a loud migration signal. Both are removed in v1.7.0:

- **`DD_TRIGGER_*` environment variables now fail startup.** Any detected `DD_TRIGGER_*` variable raises a startup error that lists every offending variable with its exact `DD_ACTION_*` / `DD_NOTIFICATION_*` replacement (action for `docker`/`dockercompose`/`portainer`/`command`, notification for every other provider), plus the `config migrate --source trigger` command and a link to this page. Drydock does not start until every listed variable is renamed.
- **`dd.trigger.include` / `dd.trigger.exclude` container labels no longer resolve to anything.** They stopped acting as a per-category fallback beneath `dd.action.include` / `dd.action.exclude` and `dd.notification.include` / `dd.notification.exclude`; only the scoped labels are read now. A container still carrying either legacy label logs an `error`-level warning (once per label key) and increments the `dd_legacy_input_total{source="label"}` counter, so a fleet that hasn't migrated its labels stays visible in the deprecation banner and Prometheus — the label is just no longer consulted for actual include/exclude filtering.

**Migration:** Prefer `DD_ACTION_*` / `DD_NOTIFICATION_*` and `dd.action.*` / `dd.notification.*`.

The migration CLI can rewrite legacy trigger prefixes for you:

```bash
# Preview changes
node dist/index.js config migrate --source trigger --dry-run

# Apply to specific files
node dist/index.js config migrate --source trigger --file .env --file compose.yaml
```

The CLI picks the replacement from the trigger provider type: `docker`, `dockercompose`, `portainer` and `command` go to `DD_ACTION_*` / `dd.action.*`, every other provider goes to `DD_NOTIFICATION_*` / `dd.notification.*`. A `dd.trigger.include` or `dd.trigger.exclude` value that mixes both kinds is split into one label per category. If a value such as `${TRIGGERS}` can only be resolved at runtime, the CLI copies it unchanged to `dd.action.*`. Check the resolved value and add a matching `dd.notification.*` label for any notification providers. It runs as a standalone text-rewriting tool over local config files — it is unaffected by the runtime removal above and stays available indefinitely as the migration path off `DD_TRIGGER_*` / `dd.trigger.*`.

The v1.8.0 [config file](https://getdrydock.com/docs/configuration/config-file) (`drydock.yml`) does not reopen this door: its two trigger sections are `action:` and `notification:`, mirroring `DD_ACTION_*` / `DD_NOTIFICATION_*` exactly, and there is no `trigger:` section. A file can't carry `DD_TRIGGER_*` under any name.

---

### Manual updates bypassing `dd.action.include` / `dd.action.exclude`

| | |
| --- | --- |
| **Deprecated in** | v1.5.0 |
| **Removed in** | v1.7.0 |
| **Affects** | Containers labeled with `dd.action.include` / `dd.action.exclude` where the labels filter out the matching docker / dockercompose / portainer action trigger (v1.7.0 ignores the legacy `dd.trigger.*` labels, see the runtime removal above) |

In v1.5.x–v1.6.x the eligibility model classified `trigger-not-included` and `trigger-excluded` as **soft** blockers: the row pill said *Trigger filtered* / *Trigger excluded*, but clicking the per-row Update button still queued the update (the confirm modal listed the soft blocker and switched the accept label to *Update anyway*). This preserved the pre-v1.5 behavior where include/exclude was an *auto-trigger* filter only — manual click bypassed it.

As of v1.7.0 both reasons are **hard** blockers, shipping together with the per-action execution policy (`dd.action.auto` container label, `AUTO=onauto` trigger mode) that separates action authorization from automatic promotion, so the manual-only escape hatch isn't removed on its own. The Update button is now locked when the labels filter out the action trigger, and the API rejects a manual update request with the blocker's message (`409`). The labels now mean what the pill always said: *this trigger does not handle this container*.

**This does not change `AUTO=oninclude`'s meaning.** A trigger left on `AUTO=oninclude` keeps its existing behavior: a matching `dd.action.include` label still grants both manual and automatic access under that mode. Only the *default-deny* outcome (no matching include/auto label at all) and the *explicit-exclude* outcome (`dd.action.exclude` match) flip from soft to hard. An operator who wants the split between manual-only and automatic access opts in by switching a trigger to `AUTO=onauto`; nothing about this flip forces that switch.

**Migration:** If legacy `dd.trigger.include` / `dd.trigger.exclude` labels are still present, first rename them to the corresponding `dd.action.*` labels (v1.7.0 no longer reads them — the migration CLI above does this rewrite). Then, if you relied on manual updates running through a trigger that the container's labels excluded, either (a) remove the `dd.action.exclude` label from the container, (b) add the trigger to the container's `dd.action.include` list (or `dd.action.auto` list, for a trigger configured with `AUTO=onauto`), or (c) configure a separate action trigger that the labels permit. The eligibility pill on the row identifies exactly which trigger / label combination is in conflict.

---

### Agent-less Home Assistant MQTT topic layout (multi-agent)

| | |
| --- | --- |
| **Deprecated in** | v1.5.0 |
| **Default flipped in** | v1.7.0 |
| **Affects** | Multi-agent deployments using the Home Assistant MQTT integration (`DD_NOTIFICATION_MQTT_<name>_HASS_ENABLED=true`) where more than one node used the default watcher name `local` |

Through v1.6.x, the Home Assistant MQTT topic layout (`<topic>/<watcher>/<container>` and the watcher-level sensor topics) had no agent segment. In a multi-agent deployment where the controller and one or more agents all used the default watcher name `local`, two containers with the same name on different agents published to — and overwrote — the same MQTT topic, watcher running-status topics collided, and the watcher-level sensor counts summed across all agents. This was the Home Assistant facet of [#386](https://github.com/CodesWhat/drydock/issues/386).

As of v1.7.0, `DD_NOTIFICATION_MQTT_<name>_HASS_AGENTTOPICSEGMENT` defaults to `true`: an `agent/<name>` segment is now inserted into every Home Assistant topic for containers owned by a remote agent, watcher running-status topics and watcher-level sensor counts are scoped per agent, and discovery-entity cleanup is scoped per agent. Controller-local container topics are unchanged either way. Setting `DD_NOTIFICATION_MQTT_<name>_HASS_AGENTTOPICSEGMENT=false` remains available as a temporary opt-out back to the old, unscoped layout; a shared watcher name across agents on that opt-out reproduces the original collision, which `warnIfAgentlessHassTopicLayoutCollides` (`app/triggers/providers/mqtt/Hass.ts`) now warns about explicitly, once per watcher name.

**What upgrading multi-agent deployments see in Home Assistant:** agent-owned container and watcher entities move to new topic paths — new entity IDs — the first time drydock starts under v1.7.0 without the opt-out set. **The old (pre-v1.7.0) discovery entities are not retroactively removed.** Discovery cleanup only clears topics drydock currently has in memory: the per-container "previous topic" tracking is an in-memory map that starts empty on every process restart, and the watcher-level and aggregate sensors never tracked a prior topic scheme at all. The pre-v1.7.0 entities stay retained on the broker and show up in Home Assistant as orphaned, frozen-at-last-state duplicates alongside the new ones until manually removed (delete the entities in Home Assistant, or clear the retained messages on the broker, once the new entities are confirmed working).

**Migration:** No action is required for the default flip itself. Update any Home Assistant automations, dashboards, or templates that reference the old (agent-less) entity IDs for agent-owned containers, and manually remove the orphaned old-path discovery entities described above. Deployments not yet ready to migrate can set `DD_NOTIFICATION_MQTT_<name>_HASS_AGENTTOPICSEGMENT=false` to keep the pre-v1.7.0 layout temporarily.

---

### MQTT state topics and Home Assistant `unique_id` keyed by container identity

| | |
| --- | --- |
| **Changed in** | v1.8.0 (first in v1.8.0-rc.1) |
| **Affects** | Hand-written MQTT subscriptions to drydock's container state topics, and the Home Assistant MQTT integration (`DD_NOTIFICATION_MQTT_<name>_HASS_ENABLED=true`) |

Through v1.7.x, a container's MQTT state topic (`<topic>/<watcher>/<container>`) and its Home Assistant discovery `unique_id` were both derived from the container's current name. A `docker rename`, or a Compose recreate that regenerates the container name from the project, service and an ordinal, changed both: the state topic moved, and because `unique_id` was derived from that topic, Home Assistant treated the renamed container as a brand-new entity. The old entity's history stayed behind under the abandoned `unique_id`, and a fresh "Unknown" entity appeared next to it.

As of v1.8.0:

- The state topic is `<topic>/<watcher>/<identitySlug>`, with the existing optional `agent/<name>` segment for remote containers. When both `com.docker.compose.project` and `com.docker.compose.service` labels are present, `identitySlug` joins the encoded project and service with a dot. Each component doubles literal hyphens and replaces literal dots with hyphens, keeping distinct pairs from sharing a topic (`getContainerIdentitySlug`, `app/triggers/providers/mqtt/naming.ts`). Without both labels, it uses the sanitized container name.
- The Home Assistant `unique_id` is `dd_` followed by the first 12 hex characters of `sha256(identity_key)` (`getHassUniqueId`, `app/triggers/providers/mqtt/Hass.ts`), independent of the topic entirely.

**Rename stability of both the state topic and the `unique_id` is a guarantee for Compose-labeled containers only.** For a container carrying both Compose labels, a rename or recreate keeps both stable while the project, service, agent and watcher stay the same. A container without both Compose labels uses its name in the topic and in its derived identity key (`agent::watcher::name`), so renaming it changes its state topic. Its `unique_id` also changes when derived from the new name, but stays stable if an existing stored `identityKey` is carried over.

**v1.8.0 automatically cleans up replaced name-based discovery topics for known containers.** With Home Assistant discovery enabled, the discovery resync publishes empty retained messages for legacy topics derived from the stored containers, including known stale-name variants, when those topics differ from the current identity-based topic. It does not enumerate every retained topic on the broker or remove the pre-v1.7 watcher and aggregate entities described above. A successful sweep records a marker in `store_metadata` for that broker URL, base topic, discovery prefix and agent-topic-segment setting (`app/store/mqtt-hass.ts`). Later resyncs skip completed routes; a publish failure leaves the route incomplete so the next resync retries it. Different routes run their own sweep.

**Migration:** Update any hand-written MQTT subscriptions (ones not going through Home Assistant discovery) to the new `<topic>/<watcher>/<identitySlug>` shape. Home Assistant automations, dashboards, or templates that reference the old entity ID for a Compose-managed container should be re-pointed once the new entity appears after the upgrade — the underlying `unique_id` is unaffected by any future rename or recreate, so this should be a one-time cost.

---

### v1.6.0 configuration and authentication removals

The following v1.4-era compatibility inputs are no longer executed in v1.6.0:

| Removed input | v1.6.0 behavior | Migration |
| --- | --- | --- |
| HTTP OIDC discovery URLs | Authentication registration rejects non-HTTPS discovery URLs. | Serve discovery over HTTPS and update `DD_AUTH_OIDC_<name>_DISCOVERY`. |
| `{SHA}`, `$apr1$`/`$1$`, `crypt`, and plain-text Basic hashes | Authentication registration accepts only the documented argon2id hash schema. | Generate an argon2id hash and update `DD_AUTH_BASIC_<name>_HASH`. |
| `WUD_*` environment variables | Ignored; only `DD_*` variables are loaded. | Rename them manually or with `node dist/index.js config migrate`. |
| `wud.*` Docker labels | Ignored; only `dd.*` labels affect runtime behavior. | Rename them manually or with `node dist/index.js config migrate`. |
| `DD_WATCHER_<name>_WATCHDIGEST` | Rejected as an unknown watcher setting. | Use `dd.watch.digest=true` per container. |
| `DD_WATCHER_<name>_WATCHATSTART` | Rejected as an unknown watcher setting; startup scans are always scheduled. | Remove it and use `CRON` to control later scans. |
| Legacy trigger template variables (`$id`, `$name`, `$watcher`, `$kind`, `$semver`, `$local`, `$remote`, `$link`, `$count`) | No alias values are supplied to templates. | Use `$container.*`, canonical update fields, and `$containers.length`. |
| Kafka trigger `clientId` | Trigger validation rejects the camel-case key. | Rename it to `clientid`. |
| Token-only Hub/DHI public instance configuration (for example `DD_REGISTRY_HUB_PUBLIC_TOKEN` without `..._PUBLIC_LOGIN`) | Registry validation fails closed instead of silently switching to anonymous access. The `TOKEN` key itself remains valid when paired with `LOGIN`. | Configure the named instance with `LOGIN`+`PASSWORD`, `LOGIN`+`TOKEN`, or `AUTH`; remove credentials entirely for intentional anonymous access. |

The migration CLI intentionally retains knowledge of the removed WUD names so it can rewrite old configuration files; this is migration support, not runtime compatibility.

---

### Agent-mode `WUD_AGENT_SECRET` / `WUD_AGENT_SECRET_FILE` fallback

| | |
| --- | --- |
| **Deprecated in** | Never — removed directly, no deprecation period |
| **Removed in** | v1.6.0-rc.1 |
| **Affects** | Agent-mode deployments (`app/agent/api/index.ts`) configured with only `WUD_AGENT_SECRET` / `WUD_AGENT_SECRET_FILE`, no `DD_AGENT_SECRET` / `DD_AGENT_SECRET_FILE` |

This is a separate, undocumented removal from the general `WUD_*` table above. Unlike the general configuration loader — which never read `WUD_*` variables at all — agent mode's secret lookup carried its own explicit fallback through v1.5.2: `process.env.DD_AGENT_SECRET ?? process.env.WUD_AGENT_SECRET` (and the equivalent for `_FILE`). v1.6.0-rc.1 dropped both fallbacks with no warning release first. An agent that had only `WUD_AGENT_SECRET` set went straight from authenticating successfully to `init()` throwing `Agent mode requires DD_AGENT_SECRET or DD_AGENT_SECRET_FILE` at startup — an error message that never mentions the `WUD_` variable the operator actually configured. This entry was never recorded at the time of the v1.6.0 release; it is added here retroactively.

**Migration:** Rename `WUD_AGENT_SECRET` to `DD_AGENT_SECRET` and `WUD_AGENT_SECRET_FILE` to `DD_AGENT_SECRET_FILE`.

---

### Legacy aggregate container stats endpoint

| | |
| --- | --- |
| **Deprecated in** | v1.5.0-rc.17 |
| **Removed in** | v1.5.0-rc.17 |
| **Compatibility response added in** | v1.5.0-rc.34 |
| **Affects** | API consumers using `GET /api/v1/containers/stats` for fleet-level CPU/memory summaries |

The legacy aggregate endpoint `GET /api/v1/containers/stats` was removed when fleet-level stats moved to the dedicated stats API. Since v1.5.0-rc.34, the old path returns **410 Gone** with migration targets instead of falling through to the `/:id` container route as container id `stats`.

**Migration:** Replace aggregate reads with `GET /api/v1/stats/summary` or `GET /api/v1/stats/summary/stream`. Use `GET /api/v1/containers/:id/stats` only for per-container stats.

---

### CORS without an explicit origin

| | |
| --- | --- |
| **Deprecated in** | v1.4.0 |
| **Removed in** | v1.5.0-rc.9 |
| **Affects** | `DD_SERVER_CORS_ENABLED=true` without `DD_SERVER_CORS_ORIGIN` |

Setting `DD_SERVER_CORS_ENABLED=true` without specifying `DD_SERVER_CORS_ORIGIN` used to fall back to `*` (all origins). Since v1.5.0-rc.9, drydock fails closed instead: startup throws `DD_SERVER_CORS_ORIGIN must be configured when CORS is enabled` and the server does not start.

**Migration:** Set `DD_SERVER_CORS_ORIGIN` explicitly. Use a specific origin (e.g., `https://myapp.example.com`) or `*` if you intentionally want to allow all origins.

---

### Unversioned `/api/*` path

| | |
| --- | --- |
| **Deprecated in** | v1.4.0 |
| **Removed in** | v1.6.0 |
| **Affects** | API consumers using `/api/...` instead of `/api/v1/...` |

`/api/*` was a backward-compatible alias for `/api/v1/*`. Since v1.6.0, unversioned `/api/*` requests (other than the exceptions below) return **410 Gone** with a JSON body pointing at the `/api/v1/` equivalent instead of being served.

**Migration:** Update all API calls to use the `/api/v1/` prefix (e.g., `/api/v1/containers` instead of `/api/containers`).

**Finding the caller:** the in-app banner for removed API path requests lists each resource that was hit and a coarse client class, for example `/api/containers/* from homepage, last seen 5 min. ago`. `none` means the request had no `User-Agent` header. The server log carries the details the banner can't: the first hit per resource and client each hour is logged at info level with the method, path (no query string), `User-Agent` and remote address, so search the log for `Removed unversioned API path hit` to find the host to fix.

**Exceptions:** the opt-in wud-card compatibility endpoints (`DD_COMPAT_WUDCARD`, default `false`) remain mounted at `/api/*` and are unaffected by this removal — the compat router dispatches its four whitelisted routes directly into the same `apiRouter` instance mounted at `/api/v1` (shared, not a second independent one — see `app/api/compat/wudcard.ts`) rather than by falling through to the (now-removed) `/api` alias, so auth and rate limiting are genuinely identical rather than merely implemented identically. They exist solely to keep the Home Assistant [wud-card](https://github.com/angryvoegi/wud-card) integration (and Homepage's native `whatsupdocker` widget, which expects the same bare-array shape) working, are off by default, and are best-effort with no compatibility guarantee — see [Server configuration](https://getdrydock.com/docs/configuration/server) for details.

Separately, `GET /api/auth/status` also keeps responding 200 at `/api/*` — unconditionally, not behind any flag — because it is registered directly on the app before the `/api` mounts rather than living inside the removed alias router. It has no removal scheduled and is documented as a standing compatibility alias for `GET /api/v1/auth/status`. `GET /api/auth/methods` used to keep responding for the same reason; see the entry immediately below for its v1.7.0 removal.

---

### Unversioned `GET /api/auth/methods` alias

| | |
| --- | --- |
| **Deprecated in** | v1.6.0 |
| **Removed in** | v1.7.0 |
| **Affects** | API consumers using `GET /api/auth/methods` |

`GET /api/auth/methods` was a legacy, unversioned auth-discovery alias kept unauthenticated so the login screen could render before a session existed. It logged a deprecation warning on each request and returned RFC 9745 `Deprecation` and RFC 8594 `Sunset` response headers pointing callers at `GET /api/v1/auth/status`. Because it was registered directly on the app, ahead of the `/api` mount, it survived the general unversioned `/api/*` removal above on its own v1.7.0 timeline. That registration is gone as of v1.7.0: the route is no longer mounted anywhere, so a request to it now falls through to the same unversioned `/api/*` **410 Gone** tombstone described above. `GET /api/auth/status` is unaffected and remains a standing compatibility alias for `GET /api/v1/auth/status` with no removal scheduled.

**Migration:** Replace `GET /api/auth/methods` with `GET /api/v1/auth/status`.

---

### Legacy auth strategies response shape (`GET /auth/strategies`)

| | |
| --- | --- |
| **Deprecated in** | v1.6.0 |
| **Removed in** | v1.8.0 (first in v1.8.0-rc.1) |
| **Affects** | Clients reading `{ strategies, warnings }` from `GET /auth/strategies` |

`GET /auth/strategies` returned the older `{ strategies, warnings }` response shape. It logged a deprecation warning on each request and returned RFC 9745 `Deprecation` and RFC 8594 `Sunset` response headers pointing callers at `GET /api/v1/auth/status`. As of v1.8.0 the route is no longer mounted for the old shape. Unlike the unversioned `/api/*` aliases above, `/auth/strategies` was never registered under the `/api` mount, so it isn't covered by that tombstone middleware; instead, `GET /auth/strategies` now has its own explicit **410 Gone** tombstone registered ahead of the authentication guard, so a request gets the same 410 response whether or not it carries credentials, rather than falling through to the SPA's catch-all route. `GET /api/auth/status` (and its versioned form `GET /api/v1/auth/status`) is unaffected and remains available.

**Migration:** Read `providers`/`errors` from `GET /api/v1/auth/status` instead of `strategies`/`warnings` from `GET /auth/strategies`.

---

### Unversioned WS `/api/log/stream` alias

| | |
| --- | --- |
| **Deprecated in** | v1.5.0 |
| **Removed in** | v1.6.0 |
| **Affects** | WebSocket clients upgrading at `/api/log/stream` instead of `/api/v1/log/stream` |

The system log stream WebSocket (`app/api/log-stream.ts`) accepted both the versioned `/api/v1/log/stream` path and the unversioned `/api/log/stream` alias, following the same transition-alias policy as the REST `/api/*` path above. Since v1.6.0, an upgrade request to the unversioned path is rejected with **410 Gone** (`The unversioned /api/log/stream path was removed in v1.6.0. Use /api/v1/log/stream instead.`) instead of being served.

**Migration:** Point WebSocket clients at `/api/v1/log/stream`.

---

### `dd.json` as the live store file

| | |
| --- | --- |
| **Deprecated in** | v1.8.0 (first in v1.8.0-rc.1) |
| **Removed in** | v1.8.0 (first in v1.8.0-rc.1, the same release) |
| **Affects** | Anything reading or backing up `/store/dd.json` directly instead of through the API |

On the v1.8 development line, SQLite replaces LokiJS as the live store. Every collection, including containers, settings, secrets, agent keys, API keys, audit history, notification history and outbox, backups, notification rules, the approval queue, update-lifecycle and retention caches, update operations, and sessions, now lives in `dd.sqlite`, one SQLite database opened by one connection. When `dd.sqlite` is absent and a legacy `dd.json` exists, startup imports the collections through a temporary database before moving the completed database into place. If `dd.sqlite` already exists, startup uses it without importing `dd.json` again. After a successful import, `dd.json` is renamed to `dd.json.pre-1.8.bak` for rollback to v1.7, unless that backup already exists. An existing backup is never overwritten; Drydock logs a warning and leaves `dd.json` in place. An import failure stops startup instead of starting with an empty store. A fresh v1.8 install never creates `dd.json`. The `lokijs` and `connect-loki` npm packages are removed from `app/package.json`.

Older builds let the session and main LokiJS engines overwrite the same JSON file. Published v1.6.1 and v1.7.0-rc.24 builds already avoid that bug by storing sessions in a separate JSON file (`dd-sessions.json` by default). v1.8 brings sessions and the other collections onto one SQLite connection. The importer prefers the sibling derived from `DD_STORE_FILE` (`dd.json` → `dd-sessions.json`, `tenant.json` → `tenant-sessions.json`), otherwise using the legacy `Sessions` collection in the main JSON store; it leaves the session JSON file untouched. `express-session` remains in use with the SQLite-backed store.

**Migration:** Read and write store state through the API (`GET/PATCH /api/v1/settings`, `/api/v1/containers`, and so on) rather than `dd.json` directly. A backup or restore tool that copied `dd.json` off disk should target `dd.sqlite` now, but a plain file copy of `dd.sqlite` (and its `-wal`/`-shm` sidecars, if present) taken while drydock is running can catch it mid-write and produce a corrupt snapshot. Either stop the container first and then copy the files, or take a consistent live backup with `sqlite3 dd.sqlite ".backup /path/out.sqlite"` (or `VACUUM INTO`) instead. Restore from one complete, consistent snapshot, never from a copy taken mid-write. `GET /api/v1/store` reports the current file names under `configuration.file` (legacy, still resolved for the one-time import) and `configuration.dbFile`.

**Downgrade:** Stop Drydock and restore the intended pre-upgrade JSON snapshot, keeping any separate session JSON file with it. An existing `.pre-1.8.bak` may be from an earlier upgrade; when it already exists, the importer preserves the current `dd.json` instead of replacing that backup. Neither JSON file includes changes made only in SQLite after the upgrade, and a fresh v1.8 install has no pre-upgrade JSON snapshot.

**Snapshot and downgrade guard:** Before applying a pending schema migration to an existing `dd.sqlite`, startup writes a consistent snapshot next to it, `dd.sqlite.pre-migration-v<schema version>-<timestamp>` (owner-only, `VACUUM INTO`), and keeps the newest three. A fresh database gets none. If the snapshot can't be written (disk full, permissions), startup stops with an error instead of migrating without a restore point. Separately, a database whose recorded schema version is newer than the highest migration the running build knows is refused: Drydock logs one error naming both versions and exits 1, so an older build can't open a database a newer one migrated. To go back, run a build at least as new as the one that last ran, or stop Drydock, copy the pre-migration snapshot over `dd.sqlite`, delete any `dd.sqlite-wal` and `dd.sqlite-shm`, and start the older build. Both safeguards first shipped in v1.8.0-rc.6. Builds before this guard (v1.8.0-rc.5 and earlier) have neither safeguard, so the refusal only protects once the older build also contains the guard. A self-update that rolls back to an older image after the new one migrated the database restarts the old container against the same `/store`; a guarded old image exits with that error (visible in `docker logs`) rather than touching the data.

---

### `DD_SERVER_FEATURE_WEBHOOK`

| | |
| --- | --- |
| **Deprecated in** | Never — removed directly, no deprecation period |
| **Removed in** | v1.4.0 |
| **Affects** | Deployments that set `DD_SERVER_FEATURE_WEBHOOK` (documented through v1.3) to enable or disable the webhook API |

The v1.3 docs listed `DD_SERVER_FEATURE_WEBHOOK` (default `true`) as the switch for the webhook endpoints. v1.4.0 replaced it with the token-authenticated webhook API gated by `DD_SERVER_WEBHOOK_ENABLED` (default `false`) and `DD_SERVER_WEBHOOK_TOKEN`, and the old variable is no longer read. The removal wasn't announced in the v1.4.0 release notes; this entry is added here retroactively.

**Migration:** Remove `DD_SERVER_FEATURE_WEBHOOK`. To use webhooks, set `DD_SERVER_WEBHOOK_ENABLED=true` and a `DD_SERVER_WEBHOOK_TOKEN`. See the [webhooks configuration](https://getdrydock.com/docs/configuration/webhooks).

## Enforced security changes (no deprecation window)

These behaviors were removed immediately rather than going through a grace period, because the deprecated behavior was itself the vulnerability — keeping it alive behind a warning would have left the hole open. They are listed here for upgrade visibility and migration guidance.

### Implicit reverse-proxy header trust for CSRF origin checks

| | |
| --- | --- |
| **Deprecated in** | v1.5.0-rc.30 |
| **Removed in** | v1.5.0-rc.30 (immediate — security fix, no grace period) |
| **Affects** | TLS-terminating reverse-proxy deployments (Traefik, Nginx, NGINX Proxy Manager, Caddy, HAProxy, Synology DSM, …) without `DD_SERVER_TRUSTPROXY` |

Before rc.30, `getExpectedOrigin()` honored `X-Forwarded-Proto` / `X-Forwarded-Host` unconditionally when validating the same-origin (CSRF) check on state-changing requests. A client could forge those headers to satisfy the check even with `trust proxy` disabled ([`a132318e`](https://github.com/CodesWhat/drydock/commit/a132318e)). rc.30 stopped trusting them unless Express `trust proxy` is enabled. Because the forgeable behavior was the vulnerability, it could not be kept alive behind a deprecation window.

A deployment that terminated TLS at a proxy but never set `DD_SERVER_TRUSTPROXY` previously worked only because the unconditional header trust masked the misconfiguration; after rc.30 it returns `403 CSRF validation failed` on every manual update / recheck / scan ([#418](https://github.com/CodesWhat/drydock/issues/418)). Since v1.5.0-rc.34, Drydock logs a startup warning when it detects `X-Forwarded-Proto: https` while `trust proxy` is disabled, so the requirement is no longer silent.

**Migration:** Set `DD_SERVER_TRUSTPROXY` to the number of proxy hops in front of Drydock (e.g. `1`), and make sure the proxy forwards `X-Forwarded-Proto` (and `X-Forwarded-Host`). See [CSRF validation failed (403) behind a reverse proxy](https://getdrydock.com/docs/faq#csrf-validation-failed-403-behind-a-reverse-proxy).

### Implicit reverse-proxy header trust for WebSocket origin checks

| | |
| --- | --- |
| **Deprecated in** | v1.6.0-rc.3 |
| **Removed in** | v1.6.0-rc.3 (immediate — security fix, no grace period) |
| **Affects** | TLS-terminating reverse-proxy deployments (Traefik, Nginx, NGINX Proxy Manager, Caddy, HAProxy, Synology DSM, …) without `DD_SERVER_TRUSTPROXY` using the log-stream (`/api/v1/log/stream`) or container log-stream (`/api/v1/containers/{id}/logs/stream`) WebSocket endpoints |

Before rc.3, `isOriginAllowed()` (`app/api/ws-upgrade-utils.ts`) validated a WebSocket upgrade's `Origin` header by comparing host only — the same gap the CSRF check above had before rc.30. rc.3 extends the check to also validate scheme, honoring `X-Forwarded-Proto` / `X-Forwarded-Host` only when Express `trust proxy` is enabled; otherwise the socket's own transport (encrypted or not) decides the expected scheme. Because the forgeable behavior was the vulnerability, it could not be kept alive behind a deprecation window.

A deployment that terminates TLS at a proxy but never set `DD_SERVER_TRUSTPROXY` will now have WebSocket upgrades to these endpoints rejected with `403`, the same way REST CSRF checks broke in rc.30.

**Migration:** Set `DD_SERVER_TRUSTPROXY` to the number of proxy hops in front of Drydock (e.g. `1`), and make sure the proxy forwards `X-Forwarded-Proto` (and `X-Forwarded-Host`). See [CSRF validation failed (403) behind a reverse proxy](https://getdrydock.com/docs/faq#csrf-validation-failed-403-behind-a-reverse-proxy).

### Command trigger process-environment inheritance

| | |
| --- | --- |
| **Deprecated in** | v1.5.0-rc.35 |
| **Removed in** | v1.5.0-rc.35 (immediate — security fix, no grace period) |
| **Affects** | `DD_ACTION_COMMAND_*` triggers whose scripts read drydock process environment variables beyond the standard shell set |

Before rc.35, the command trigger spawned user-authored scripts with the entire drydock process environment — including every `DD_*` secret (registry tokens, notification tokens, agent secrets). Any command script, or any binary it invoked, could read credentials it had no need for. Because the inherited-secrets behavior was itself the exposure, it could not be kept alive behind a deprecation window.

Since rc.35 the child environment is a fixed allowlist (`PATH`, `HOME`, `SHELL`, `USER`, `LANG`, `LC_ALL`, `TZ`, `TMPDIR`, `TMP`, `TEMP`) plus the drydock-provided container variables, which are unchanged.

**Migration:** Scripts that legitimately need additional variables from the drydock process name them explicitly with `DD_ACTION_COMMAND_{name}_ENV` (comma-separated), e.g. `DD_ACTION_COMMAND_LOCAL_ENV=KUBECONFIG,DOCKER_HOST`. See the [command trigger docs](https://getdrydock.com/docs/configuration/triggers/command).

### HTTP trigger requests to cloud metadata endpoints

| | |
| --- | --- |
| **Deprecated in** | v1.5.0-rc.35 |
| **Removed in** | v1.5.0-rc.35 (immediate — security fix, no grace period) |
| **Affects** | `DD_NOTIFICATION_HTTP_*` triggers targeting link-local addresses (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`) |

Before rc.35, the HTTP trigger sent requests to any syntactically valid URL, including cloud instance-metadata services (`169.254.169.254` and friends) — an SSRF primitive for anyone able to influence trigger configuration. Requests resolving to link-local/metadata ranges are now rejected before sending. Private-network (RFC-1918) and localhost targets are unaffected — they remain the normal self-hosted case.

**Migration:** The rare deployment that genuinely needs a link-local target sets `DD_NOTIFICATION_HTTP_{name}_ALLOWMETADATA=true` on that trigger. See the [http trigger docs](https://getdrydock.com/docs/configuration/triggers/http).

### Anonymous-auth grandfather path for upgrades

| | |
| --- | --- |
| **Deprecated in** | v1.6.0-rc.3 |
| **Removed in** | v1.6.0-rc.3 (immediate — security fix, no grace period) |
| **Affects** | Upgrading instances (an existing `/store/dd.json`) with no authentication configured, or with anonymous auth enabled but not explicitly confirmed |

Before rc.3, an upgrading instance with no auth strategy configured was let through with anonymous access and a startup warning — the same grandfather path drydock used before v1.4.0 enforced authentication on fresh installs. rc.3 removes it: `app/authentications/providers/anonymous/Anonymous.ts` now rejects unconfirmed anonymous registration for upgrades exactly as it already did for fresh installs. The registry fallback catches that registration error, so the process continues running while protected API requests are rejected with `401`, auth discovery/status remains public, `/health` returns `503`, and the SPA shell cannot read protected application data. Because the warn-and-serve behavior was itself the exposure — an open dashboard reachable without credentials — it could not be kept alive behind a deprecation window.

**Migration:** Set `DD_AUTH_BASIC_<name>_USER`/`_HASH` (or configure OIDC) before upgrading, or set `DD_ANONYMOUS_AUTH_CONFIRM=true` to explicitly keep the instance anonymous. See [Authentication](https://getdrydock.com/docs/configuration/authentications).

### Session cookie renamed `connect.sid` → `drydock.sid`

| | |
| --- | --- |
| **Deprecated in** | v1.6.0-rc.3 |
| **Removed in** | v1.6.0-rc.3 (immediate — security fix, no grace period) |
| **Affects** | Every authenticated session, Basic and OIDC alike |

Before rc.3, drydock served sessions under Express's default cookie name, `connect.sid` — the same name countless other Express apps use, making a drydock session fingerprintable and a potential collision risk with another Express app on the same host/path. rc.3 renames the cookie to `drydock.sid`. Because a shared, guessable session-cookie name was itself the exposure, it could not be kept alive behind a deprecation window.

**Migration:** None required. Existing `connect.sid` cookies are simply no longer recognized, so every user is signed out once on upgrade and needs to log back in. No data is lost.

### Image-baked lifecycle hook labels

| | |
| --- | --- |
| **Deprecated in** | v1.7.0 (first enforced in v1.7.0-rc.20) |
| **Removed in** | v1.7.0 (immediate, security fix, no grace period) |
| **Affects** | Installs with `DD_HOOKS_ENABLED=true` that relied on `dd.hook.*` labels set with `LABEL` in an image |

Before this change, a `dd.hook.pre`, `dd.hook.post`, `dd.hook.pre.abort` or `dd.hook.timeout` label baked into an image ran as if you had set it on the container. Docker copies an image's `LABEL` instructions onto every container created from it, so anyone who controls an image could make Drydock run a command on your host at the next update ([GHSA-prfp-h8qf-63jg](https://github.com/CodesWhat/drydock/security/advisories/GHSA-prfp-h8qf-63jg)). Drydock now only runs hook labels set on the container itself. A `dd.hook.*` label whose key and value match the image's is ignored with a warning, and it is also left out when Drydock recreates a container, so an image label can no longer turn into a container label. Each update that ignores one also writes a `hook-label-ignored` audit entry listing the label keys (never the commands).

**Migration:** Set `dd.hook.*` on the container (Compose `labels:` or `docker run --label`), not in the image. If you build the images yourself and want hooks baked into them, set `DD_HOOKS_ALLOW_IMAGE_LABELS=true` to restore the old behavior, and only do that for images you control. See [Hooks](https://getdrydock.com/docs/configuration/hooks#labels-baked-into-images). The fix runs on the agent for agent-run updates, so upgrade agents to 1.7.0 or later too. Drydock logs a warning and flags the agent in the Agents view while one older than 1.7.0 is connected.

### OIDC bearer tokens must be issued for this client

| | |
| --- | --- |
| **Deprecated in** | Not deprecated (enforced security fix) |
| **Removed in** | v1.8.1 (immediate, security fix, no grace period) |
| **Affects** | Installs with an OIDC authentication configured whose API callers send an OIDC access token as `Authorization: Bearer` |

Before this change, Drydock accepted any access token the configured IdP would answer a userinfo call for, whichever client it was issued to. A token minted for an unrelated application on the same IdP therefore authenticated against the Drydock API. Drydock now verifies the token (JWT signature through the IdP's JWKS, or RFC 7662 introspection for opaque tokens) and requires it to be issued for this client: `aud` contains the client ID, or `azp` or `client_id` equals it. A token that can't be verified either way is rejected, and the browser login flow is unaffected.

As of v1.8 the bearer path is also off by default. Implicit, always-on OIDC bearer acceptance is replaced by an opt-in with audience validation, so an `Authorization: Bearer` access token is rejected like any unauthenticated request (with a rate-limited warning in the log) until you enable it.

**Migration:** Set `DD_AUTH_OIDC_{name}_BEARER=true` to restore bearer authentication. Request the access token for the Drydock client. If your IdP puts a separate API audience on it, list that audience in `DD_AUTH_OIDC_{name}_BEARERAUDIENCES`. See [OIDC bearer tokens](https://getdrydock.com/docs/configuration/authentications/oidc#bearer-tokens).

### OIDC email allowlists require a verified email

| | |
| --- | --- |
| **Deprecated in** | Not deprecated (enforced security fix) |
| **Removed in** | v1.9.0-rc.4 (immediate, security fix, no grace period) |
| **Affects** | Installs using `DD_AUTH_OIDC_{auth_name}_ALLOWEDEMAILS` or `ALLOWEDEMAILDOMAINS` whose IdP omits `email_verified` |

Before this change, an email that arrived without an `email_verified` claim was accepted, and a verification claim from the ID token could be combined with a different email from userinfo. Allowlisted logins now need `email_verified: true`, so a provider that omits the claim denies the login. An explicit `email_verified: false` is always denied.

**Migration:** If your IdP leaves the claim out for directory-controlled addresses, set `DD_AUTH_OIDC_{auth_name}_ALLOWUNVERIFIEDEMAIL=true` to accept a missing claim. `DD_AUTH_OIDC_{auth_name}_REQUIREEMAILVERIFIED=true` still denies a missing claim even then. See [OIDC](https://getdrydock.com/docs/configuration/authentications/oidc).

### Anonymous access can't create credentials or write configuration

| | |
| --- | --- |
| **Deprecated in** | Not deprecated (enforced security fix) |
| **Removed in** | v1.9.0-rc.4 (immediate, security fix, no grace period) |
| **Affects** | Installs running with anonymous access (`DD_ANONYMOUS_AUTH_CONFIRM=true`) that create API keys, register Edge agent keys, write the configuration file or reveal container environments |

API key creation, Edge agent key registration and configuration file writes (`PUT /api/v1/config/:section` and the watcher, notification and action editors) now return `403` with `details.reason` set to `anonymous-enrollment` when the request comes from anonymous access, so a credential that outlives a switch to authenticated access needs a named issuer. `POST /api/v1/containers/:id/env/reveal` also needs a signed-in user and returns `403` under anonymous access. Listing and revoking keys, and reading the configuration, are unchanged.

**Migration:** Sign in with a user session to create keys, register Edge agent keys, edit the configuration or reveal an environment. If you ran with `DD_ANONYMOUS_AUTH_CONFIRM=true` on an earlier version, review your API keys and Edge agent keys and revoke any you don't recognise.

### API keys can't write authentication or command configuration

| | |
| --- | --- |
| **Deprecated in** | Not deprecated (enforced security fix) |
| **Removed in** | v1.9.0-rc.4 (immediate, security fix, no grace period) |
| **Affects** | Automation that writes the `auth` section or command settings through `PUT /api/v1/config/:section` with an API key |

`PUT /api/v1/config/auth` answers `403` with `details.reason` set to `api-key-auth-configuration` for any API key, whatever its scopes. A write that sets a command action (`action.command.*`), a scanner `command` (`security.<provider>.command`) or scanner `args` (`security.<provider>.args`) answers `403` with `details.reason` set to `api-key-command-configuration`. Other keys in those sections, and other sections within the `admin` scope, are unchanged. Trivy and Syft extra arguments also refuse a short flag with its value attached (`-ftemplate`, `-o/path`), and Trivy refuses `--template` and `-t`.

**Migration:** Make those writes from a user session. Edit the file directly if you manage it as code.

### Registry URLs can't carry credentials

| | |
| --- | --- |
| **Deprecated in** | Not deprecated (enforced security fix) |
| **Removed in** | v1.9.0-rc.4 (immediate, security fix, no grace period) |
| **Affects** | Registry configs whose URL contains `user:password@`: `url` for custom, Artifactory, Codeberg, Forgejo, Gitea, Harbor and Nexus, and `url` or `authurl` for GitLab and Mau |

These options now reject a `user:password@` section and name the login, password, auth and token options as the place for credentials. Registry configuration is also stripped of any URL credentials before it is logged at startup, returned by the registry and debug APIs, or kept in the browser's last-known cache.

**Migration:** Move the credentials to the dedicated options and rotate any credential that was ever embedded in a URL.

### Image-baked security gate, action and compose sync labels

| | |
| --- | --- |
| **Deprecated in** | Not deprecated (enforced security fix) |
| **Removed in** | v1.9.0-rc.4 (immediate, security fix, no grace period) |
| **Affects** | Containers that relied on `dd.security.gate=off`, `dd.action.include`, `dd.action.auto` or compose file sync labels set with `LABEL` in an image |

Docker copies an image's `LABEL` instructions onto every container created from it. Drydock now reads the labels of the image the container was created from, by image ID, and ignores a `dd.security.gate=off`, `dd.action.include` or `dd.action.auto` value the image itself carries, so the vulnerability scan still runs and no action trigger or automatic update is granted. Compose file sync only writes a file when the compose labels were set on the container by Compose, not baked into its image. If the image can't be read, the update is scanned and a warning is logged.

**Migration:** Set these labels at runtime, on the container (Compose `labels:`, `docker run --label`, a swarm service) or through a Drydock label override. For `dd.action.include` and `dd.action.auto`, a value on the container that is identical to the image's is still ignored, so use a different spelling such as the full trigger ID `docker.local` where the image says `local`. To turn the gate off for every container, use `DD_SECURITY_GATE_MODE=off`.

### Update webhook and Home Assistant install honor the container actions switch

| | |
| --- | --- |
| **Deprecated in** | Not deprecated (enforced security fix) |
| **Removed in** | v1.9.0-rc.4 (immediate, security fix, no grace period) |
| **Affects** | Installs with `DD_SERVER_FEATURE_CONTAINERACTIONS=false` that still used `POST /api/v1/webhook/update/:containerName` or the Home Assistant MQTT install command and "Update now" button |

Both paths used to bypass the switch. The update webhook now returns `403` instead of queuing an update, and the Home Assistant MQTT install command and "Update now" button refuse to queue one, matching the other container action endpoints.

**Migration:** Set `DD_SERVER_FEATURE_CONTAINERACTIONS=true` if you want these paths to keep queuing updates.

### Outbox discard and CI rebuild triggers need higher scopes

| | |
| --- | --- |
| **Deprecated in** | Not deprecated (enforced security fix) |
| **Removed in** | v1.9.0-rc.4 (immediate, security fix, no grace period) |
| **Affects** | API keys and operators that discard notification outbox entries or fire `githubdispatch` and `gitlabpipeline` triggers by hand |

Discarding a queued notification (`DELETE /api/v1/notifications/outbox/:id`) needs `admin`, where a key with only `triggers:test` used to be enough. Firing a `githubdispatch` or `gitlabpipeline` trigger by hand needs `containers:update` instead of `triggers:test`, because both start a CI run with Drydock's configured credential. Retrying an outbox entry for one of those providers, for an action provider, or for a trigger that is no longer registered also needs `containers:update`. Failed action runs are no longer queued in the outbox.

**Migration:** Give the key the higher scope, or the user the `admin` or `operator` role. See [roles](https://getdrydock.com/docs/configuration/authentications/roles).
