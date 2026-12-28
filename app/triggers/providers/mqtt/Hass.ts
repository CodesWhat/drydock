import { createHash } from 'node:crypto';
import type { MqttClient } from 'mqtt';
import { recordAuditEvent } from '../../../api/audit-events.js';
import { areContainerActionsEnabled } from '../../../api/container-update-dispatch.js';
import { providers as iconProviders, normalizeSlug } from '../../../api/icons/providers.js';
import { getVersion } from '../../../configuration/index.js';
import { deriveVersionIdentity } from '../../../configuration/version-identity.js';
import {
  type ContainerLifecycleEventPayload,
  registerContainerAdded,
  registerContainerRemoved,
  registerContainerUpdated,
  registerWatcherStart,
  registerWatcherStop,
} from '../../../event/index.js';
import { type Container, deriveContainerIdentityKey } from '../../../model/container.js';
import * as registry from '../../../registry/index.js';
import * as containerStore from '../../../store/container.js';
import * as mqttHassStore from '../../../store/mqtt-hass.js';
import { requestContainerUpdate, UpdateRequestError } from '../../../updates/request-update.js';
import { getErrorMessage } from '../../../util/error.js';
import { HassCommandRateLimiter } from './hass-command-rate-limiter.js';
import {
  buildHassReleaseSummary,
  getHassButtonCommandTopic,
  getHassButtonCommandTopicFilters,
  getHassButtonResultTopic,
  getHassCommandTopicFilters,
  getHassCommandTopicFromStateTopic,
  getStateTopicFromCommandTopic,
  HASS_BUTTON_ACTIONS,
  HASS_BUTTON_PRESS_PAYLOAD,
  HASS_COMMAND_QOS,
  HASS_INSTALL_PAYLOAD,
  type HassButtonAction,
  isHassButtonPressPayload,
  isHassInstallPayload,
  parseHassButtonCommandTopic,
  resolveHassCommandContainer,
} from './hass-commands.js';
import { HASS_UPDATE_STATE_KEY } from './hass-progress.js';
import {
  getSanitizedCanonicalContainerName,
  getStaleSanitizedContainerNameCandidates,
} from './naming.js';
import {
  getAvailabilityTopic,
  getContainerStateTopic,
  getContainerStateTopicFromName,
  getWatcherTopicPrefix,
  HASS_AVAILABILITY_OFFLINE,
  HASS_AVAILABILITY_ONLINE,
  normalizeAgentValue,
} from './topics.js';

const HASS_DEVICE_ID = 'drydock';
const HASS_DEVICE_NAME = 'drydock';
const HASS_MANUFACTURER = 'drydock';
// Installed version plus live install progress (#210). HA renders this template
// against the state payload and parses the RESULT as JSON, reading `in_progress` and
// `update_percentage` only when that result is a JSON object; a template rendering a
// bare version string (what this used to be) means HA never sees either field, so the
// Install button spins with no feedback until the next watch cycle. `update_state` is
// built in `hass-progress.ts` and re-emitted verbatim here. The `is defined` guard
// keeps the old scalar behaviour for a payload that predates the key — a retained
// message published by an older drydock, still on the broker until the next publish.
const HASS_ENTITY_VALUE_TEMPLATE = `{% if value_json.${HASS_UPDATE_STATE_KEY} is defined %}{{ value_json.${HASS_UPDATE_STATE_KEY} | to_json }}{% else %}{{ value_json.image_tag_value }}{% endif %}`;
// Newest version. When no update is pending, container.result is absent, so
// result_tag/result_digest never appear in the flattened payload. Fall back to
// the installed tag (image_tag_value) so HA resolves latest == installed ("up to
// date") instead of rendering an empty string — which HA silently discards,
// leaving both "Newest version" and the entity state permanently Unknown (#491).
// The `if value_json.result_digest` guard also avoids the `Undefined[:15]` slice
// error HA's Jinja throws when a digest-kind report carries no result_digest.
const HASS_LATEST_VERSION_TEMPLATE =
  '{% if value_json.update_kind_kind == "digest" %}{{ value_json.result_digest[:15] if value_json.result_digest else value_json.image_tag_value }}{% else %}{{ value_json.result_tag if value_json.result_tag else value_json.image_tag_value }}{% endif %}';
const HASS_DEFAULT_ENTITY_PICTURE =
  'https://raw.githubusercontent.com/CodesWhat/drydock/main/docs/assets/whale-logo.png';
export const HASS_CONTAINER_STATE_TOPIC_TRACK_LIMIT = 10_000;
// #210 — per-container hardcoded v1 rate limit for hass install commands
const HASS_COMMAND_RATE_LIMIT_MS = 30_000;

interface HassClient {
  publish: (
    topic: string,
    message: string,
    options?: {
      retain?: boolean;
    },
    callback?: (error?: Error | null) => void,
  ) => Promise<unknown> | unknown;
  // #210 — optional: only the real mqtt.MqttClient (or a fully-capable test
  // double) needs to satisfy these; hass.commands=false should not force
  // every caller's client to support subscriptions.
  subscribeAsync?: (topic: string | string[], opts?: { qos?: 0 | 1 | 2 }) => Promise<unknown>;
  unsubscribeAsync?: (topic: string | string[]) => Promise<unknown>;
  on?: (
    event: 'message',
    listener: (topic: string, payload: Buffer, packet: { retain: boolean }) => void,
  ) => unknown;
  removeListener?: (
    event: 'message',
    listener: (topic: string, payload: Buffer, packet: { retain: boolean }) => void,
  ) => unknown;
}

// #210 — the subset of the real mqtt.MqttClient needed to run hass install commands
type HassCommandCapableClient = HassClient &
  Pick<MqttClient, 'subscribeAsync' | 'unsubscribeAsync' | 'on' | 'removeListener'>;

function hasHassCommandCapableClient(client: HassClient): client is HassCommandCapableClient {
  const c = client as Partial<HassCommandCapableClient>;
  return (
    typeof c.subscribeAsync === 'function' &&
    typeof c.unsubscribeAsync === 'function' &&
    typeof c.on === 'function' &&
    typeof c.removeListener === 'function'
  );
}

// The watcher surface the check button drives, same as the API's watch handler.
interface HassCheckWatcher {
  getContainers?: () => Promise<Container[]>;
  watchContainer: (
    container: Container,
    options?: { emitBatchEvent?: boolean },
  ) => Promise<
    | {
        container?: { updateAvailable?: boolean; error?: { message?: string } };
        superseded?: boolean;
      }
    | undefined
  >;
}

interface HassConfiguration {
  topic: string;
  // Optional here because Hass's own unit tests construct a bare
  // `{ topic, hass }` configuration; a real Hass instance is always
  // constructed from `Mqtt.ts`'s `MqttConfiguration`, which has this set
  // (roadmap 7-STORE slice 10 review finding 2 — the one-shot cleanup
  // marker's route key is built from it, see
  // `getIdentityTopicCleanupRouteKey`).
  url?: string;
  hass: {
    prefix: string;
    discovery: boolean;
    agenttopicsegment?: boolean;
    commands?: boolean;
    buttons?: boolean;
    devicepercontainer?: boolean;
  };
}

// Deprecation: "Agent-less Home Assistant MQTT topic layout (multi-agent)"
// (DEPRECATIONS.md) — warn once per watcher name when the agent-less layout
// is actually in collision (>1 distinct agent sharing the watcher name)
// rather than on every use, since single-node deployments are unaffected.
const warnedAgentlessHassTopicLayoutWatchers = new Set<string>();

interface HassLogger {
  info: (message: string) => void;
  warn: (message: string) => void;
  debug: (message: string) => void;
}

/**
 * Get hass entity unique id.
 * @param topic
 * @return {*}
 */
function getHassEntityId(topic) {
  const entityId = topic.replaceAll('/', '_');
  if (/^[a-zA-Z0-9_-]+$/.test(entityId)) {
    return entityId;
  }
  const suffix = createHash('sha256').update(topic).digest('hex').slice(0, 12);
  return `${entityId.replaceAll(/[^a-zA-Z0-9_-]/g, '_')}_${suffix}`;
}

/**
 * Home Assistant `unique_id` for a container's update sensor, derived from
 * the container's durable identity key instead of its MQTT state topic. The
 * state topic changes on a rename or a Compose recreate (it is built from
 * `getContainerIdentitySlug`); `unique_id` is what HA actually uses to keep an
 * entity's history and dashboard placement across a discovery payload update,
 * so keeping it independent of the topic is what stops a rename from orphaning
 * the entity and spawning a duplicate "Unknown" ghost next to it. `dd_` keeps
 * the id from starting with a bare hex digit; 12 hex characters match the
 * length of a Docker short id for a familiar shape (the two are unrelated
 * otherwise — this is a hash of the identity key, not of any Docker id).
 *
 * Rename stability of both the topic and (when this falls through to
 * `deriveContainerIdentityKey`, i.e. `container.identityKey` was never
 * stored) `unique_id` is a Compose guarantee: `deriveContainerIdentityKey`
 * only omits the container's own name from the key when Compose project/
 * service labels are present, so a container with no Compose labels gets a
 * key built from its current name and both the topic and this fallback
 * `unique_id` change on every rename, same as before. `unique_id` derived
 * from a stored `container.identityKey` is stable regardless of Compose,
 * because that key was captured once and persisted rather than
 * re-derived from the container's current name on every call.
 */
function getHassUniqueId(container: Container): string {
  const identityKey = container.identityKey ?? deriveContainerIdentityKey(container);
  return `dd_${createHash('sha256')
    .update(identityKey ?? '')
    .digest('hex')
    .slice(0, 12)}`;
}

/**
 * Get HA drydock device info.
 * @returns {*}
 */
function getHaDevice() {
  return {
    identifiers: [HASS_DEVICE_ID],
    manufacturer: HASS_MANUFACTURER,
    model: HASS_DEVICE_ID,
    name: HASS_DEVICE_NAME,
    sw_version: deriveVersionIdentity(getVersion()).version,
  };
}

/**
 * The container's image name, used as the HA device model. Absent for a
 * container the store never recorded an image for, in which case the key is
 * dropped from the payload entirely (`JSON.stringify` omits `undefined`)
 * rather than published as an empty string, which HA would render as a blank
 * model row on the device page.
 */
function getHaContainerDeviceModel(container: { image?: { name?: unknown } }): string | undefined {
  const imageName = container.image?.name;
  return typeof imageName === 'string' && imageName !== '' ? imageName : undefined;
}

/**
 * HA device info for a single watched container (roadmap 7.8, #210).
 *
 * `identifiers` reuses `getHassUniqueId` verbatim instead of deriving a
 * second key from the same container identity, so the device id and the
 * update entity's `unique_id` can never drift apart: both survive a rename
 * and a Compose recreate for a Compose-labeled container, and both change
 * together on a rename for a container Compose never labeled (see
 * `getHassUniqueId`).
 *
 * `via_device` nests the container device under the single drydock device
 * that keeps the global and watcher-level entities. Current Home Assistant
 * (2024.12+, home-assistant/core#131588) stub-creates the parent device on
 * first sight of `via_device`, so publish ordering doesn't matter there; on
 * older HA the link heals on the next discovery publish.
 */
function getHaContainerDevice(container: Container, stateTopic: string) {
  return {
    identifiers: [`${HASS_DEVICE_ID}_${getHassUniqueId(container)}`],
    manufacturer: HASS_MANUFACTURER,
    model: getHaContainerDeviceModel(container),
    name: container.displayName || getHassEntityId(stateTopic),
    via_device: HASS_DEVICE_ID,
  };
}

/**
 * Sanitize icon to meet hass requirements.
 * @param icon
 * @return {*}
 */
function sanitizeIcon(icon) {
  if (typeof icon !== 'string') {
    return '';
  }
  const normalized = icon.trim();
  if (!normalized || normalized.startsWith('http://') || normalized.startsWith('https://')) {
    return normalized;
  }
  return normalized
    .replace(/^mdi-/i, 'mdi:')
    .replace(/^fa-/i, 'fa:')
    .replace(/^fab-/i, 'fab:')
    .replace(/^far-/i, 'far:')
    .replace(/^fas-/i, 'fas:')
    .replace(/^hl-/i, 'hl:')
    .replace(/^sh-/i, 'sh:')
    .replace(/^si-/i, 'si:');
}

function resolveEntityPicture(icon?: string): string {
  const sanitizedIcon = sanitizeIcon(icon);
  if (!sanitizedIcon) {
    return HASS_DEFAULT_ENTITY_PICTURE;
  }
  if (sanitizedIcon.startsWith('http://') || sanitizedIcon.startsWith('https://')) {
    return sanitizedIcon;
  }

  const iconMatch = sanitizedIcon.match(/^(sh|hl|si):(.+)$/i);
  if (!iconMatch) {
    return HASS_DEFAULT_ENTITY_PICTURE;
  }

  const provider = iconMatch[1].toLowerCase();
  const rawSlug = iconMatch[2];
  const cdnMap = {
    sh: iconProviders.selfhst,
    hl: iconProviders.homarr,
    si: iconProviders.simple,
  };
  // Provider is guaranteed to be sh|hl|si by the regex above
  const cdn = cdnMap[provider as keyof typeof cdnMap];
  const slug = normalizeSlug(rawSlug.trim(), cdn.extension);
  return cdn.url(slug);
}

function resolveEntityPictureOverride(container: {
  displayPicture?: string;
  labels?: Record<string, string>;
}): string | undefined {
  const configuredPicture = container.displayPicture || container.labels?.['dd.display.picture'];
  if (typeof configuredPicture !== 'string') {
    return undefined;
  }
  const normalized = configuredPicture.trim();
  if (!normalized) {
    return undefined;
  }
  if (!normalized.startsWith('http://') && !normalized.startsWith('https://')) {
    return undefined;
  }
  return normalized;
}

class Hass {
  client: HassClient;

  configuration: HassConfiguration;

  log: HassLogger;

  private containerStateTopicById = new Map<string, string>();

  private isContainerAllowed: (container: Container) => boolean;

  // #491 — containers excluded from the trigger (mustTrigger()=false) must
  // not keep a stale discovery entity around. Tracks which excluded
  // containers have already had their sensor cleaned up, so a repeat
  // containerAdded/containerUpdated event for the same still-excluded
  // container does not re-publish the (empty) removal payload on every
  // watch cycle. Cleared when the container is re-included so a later
  // re-exclusion cleans again.
  private cleanedExcludedContainerKeys = new Set<string>();

  private containerSyncQueueByKey = new Map<string, Promise<void>>();

  private aggregateSensorSync: Promise<void> = Promise.resolve();

  private acceptingProviderWork = true;

  private providerWork = new Set<Promise<void>>();

  private unregisterContainerAdded?: () => void;
  private unregisterContainerUpdated?: () => void;
  private unregisterContainerRemoved?: () => void;
  private unregisterWatcherStart?: () => void;
  private unregisterWatcherStop?: () => void;

  // #210
  private commandTopicFilters?: string[];
  private commandMessageHandler?: (
    topic: string,
    payload: Buffer,
    packet: { retain: boolean },
  ) => void;
  private commandRateLimiter = new HassCommandRateLimiter({
    minIntervalMs: HASS_COMMAND_RATE_LIMIT_MS,
  });
  // #210 — true only while a command subscription is actually live. The
  // discovery payload gates the Install button on this (not just the config
  // flag) so we never advertise a button we are not listening for — e.g. a
  // publish-only broker ACL where subscribeAsync rejects.
  private commandSubscriptionActive = false;

  constructor({
    client,
    configuration,
    log,
    isContainerAllowed,
  }: {
    client: HassClient;
    configuration: HassConfiguration;
    log: HassLogger;
    isContainerAllowed: (container: Container) => boolean;
  }) {
    this.client = client;
    this.configuration = configuration;
    this.log = log;
    this.isContainerAllowed = isContainerAllowed;

    // Subscribe to container events to sync HA
    this.unregisterContainerAdded = registerContainerAdded((container) =>
      this.isolateContainerSync(container, () => this.syncContainerSensor(container)),
    );
    this.unregisterContainerUpdated = registerContainerUpdated((container) =>
      this.isolateContainerSync(container, () => this.syncContainerSensor(container)),
    );
    this.unregisterContainerRemoved = registerContainerRemoved((container) =>
      this.isolateContainerSync(container, () => {
        // #491 — a re-included container starts clean again, so drop its key
        // here too (not just on re-inclusion in syncContainerSensor).
        this.cleanedExcludedContainerKeys.delete(this.getContainerSyncKey(container));
        return this.removeContainerSensor(container);
      }),
    );

    // Subscribe to watcher events to sync HA
    this.unregisterWatcherStart = registerWatcherStart((watcher) =>
      this.isolateWatcherSync(watcher, true),
    );
    this.unregisterWatcherStop = registerWatcherStop((watcher) =>
      this.isolateWatcherSync(watcher, false),
    );
  }

  async deregister(): Promise<void> {
    this.acceptingProviderWork = false;

    this.unregisterContainerAdded?.();
    this.unregisterContainerAdded = undefined;

    this.unregisterContainerUpdated?.();
    this.unregisterContainerUpdated = undefined;

    this.unregisterContainerRemoved?.();
    this.unregisterContainerRemoved = undefined;

    this.unregisterWatcherStart?.();
    this.unregisterWatcherStart = undefined;

    this.unregisterWatcherStop?.();
    this.unregisterWatcherStop = undefined;

    while (this.providerWork.size > 0) {
      await Promise.allSettled(this.providerWork);
    }

    // #210 — unwind the command subscription, if one was ever established
    if (this.commandMessageHandler && hasHassCommandCapableClient(this.client)) {
      this.client.removeListener('message', this.commandMessageHandler);
    }
    this.commandMessageHandler = undefined;

    if (this.commandTopicFilters && hasHassCommandCapableClient(this.client)) {
      try {
        await this.client.unsubscribeAsync(this.commandTopicFilters);
      } catch (error: unknown) {
        this.log.warn(`Failed to unsubscribe hass command topics (${getErrorMessage(error)})`);
      }
    }
    this.commandTopicFilters = undefined;
    this.commandSubscriptionActive = false;
    this.commandRateLimiter.clear();

    this.containerStateTopicById.clear();
    this.cleanedExcludedContainerKeys.clear();
  }

  /**
   * Subscribe to the fixed-depth hass install-command topic filters. No-op
   * when `hass.commands` is off, or when the configured client does not
   * support subscriptions (e.g. `hass.enabled=true` with a publish-only
   * client). Called explicitly by Mqtt.ts after constructing this instance —
   * not from the constructor — so a broker ACL that denies subscribe (but
   * allows publish) degrades to "commands don't work" instead of failing
   * `initTrigger()` outright.
   * @returns {Promise<void>}
   */
  async initCommandSubscription(): Promise<void> {
    if (!this.configuration.hass.commands && !this.configuration.hass.buttons) {
      return;
    }
    if (!hasHassCommandCapableClient(this.client)) {
      this.log.warn(
        'Home Assistant install commands or buttons are enabled but the MQTT client does not support subscriptions; skipping.',
      );
      return;
    }
    try {
      this.commandMessageHandler = (topic, payload, packet) => {
        void this.handleCommandMessage(topic, payload, packet).catch((error: Error) => {
          this.log.warn(`Error handling hass command message on [${topic}] (${error.message})`);
        });
      };
      this.client.on('message', this.commandMessageHandler);
      const filters = [
        ...(this.configuration.hass.commands
          ? getHassCommandTopicFilters(this.configuration.topic)
          : []),
        ...(this.configuration.hass.buttons
          ? getHassButtonCommandTopicFilters(this.configuration.topic)
          : []),
      ];
      await this.client.subscribeAsync(filters, { qos: HASS_COMMAND_QOS });
      this.commandTopicFilters = filters;
      this.commandSubscriptionActive = true;
    } catch (error: unknown) {
      this.log.warn(
        `Failed to subscribe to Home Assistant command topics (${getErrorMessage(error)})`,
      );
      if (this.commandMessageHandler && hasHassCommandCapableClient(this.client)) {
        this.client.removeListener('message', this.commandMessageHandler);
      }
      this.commandMessageHandler = undefined;
      this.commandSubscriptionActive = false;
    }
  }

  /**
   * Reconcile retained Home Assistant discovery with every container already
   * loaded from the durable store. Container-level failures are isolated so a
   * broker publish failure cannot abort MQTT trigger startup.
   */
  async resyncDiscovery(): Promise<void> {
    let containers: Container[];
    try {
      containers = containerStore.getContainers({}) as Container[];
    } catch (error: unknown) {
      this.log.warn(
        `Failed to load containers for hass discovery resync (${getErrorMessage(error)})`,
      );
      return;
    }

    await this.cleanupLegacyIdentityTopics(containers);

    let previousSnapshot = Promise.resolve();
    const snapshotSyncs = containers.map((container) => {
      const waitForPreviousSnapshot = previousSnapshot;
      const queuedSync = this.enqueueContainerSync(container, async () => {
        await waitForPreviousSnapshot;
        await this.syncContainerSensor(container);
      });
      const isolatedSync = queuedSync.catch((error: unknown) => {
        this.log.warn(
          `Failed to resync hass discovery for container [${container.name}] (${getErrorMessage(error)})`,
        );
      });
      previousSnapshot = isolatedSync;
      return isolatedSync;
    });

    await Promise.all(snapshotSyncs);
  }

  /**
   * Handle an inbound hass install-command message. Resolves the state topic
   * back to a live container via a fresh `containerStore.getContainers({})`
   * scan (see #210 plan Gotcha B — the event-driven `containerStateTopicById`
   * cache is deliberately not reused here, since it starts empty on every
   * trigger re-init and would silently drop commands until the next full
   * watch cycle) and, on a clean resolve, delegates to the same
   * `requestContainerUpdate()` used by the webhook trigger.
   * @param topic
   * @param payload
   * @param packet
   * @returns {Promise<void>}
   */
  private async handleCommandMessage(
    topic: string,
    payload: Buffer,
    packet: { retain: boolean },
  ): Promise<void> {
    if (packet.retain) {
      this.log.debug(`Ignoring retained hass command message on [${topic}]`);
      return;
    }
    const buttonCommand = this.configuration.hass.buttons
      ? parseHassButtonCommandTopic(topic, this.configuration.topic)
      : undefined;
    if (buttonCommand) {
      await this.handleButtonCommand(topic, payload, buttonCommand);
      return;
    }
    if (!this.configuration.hass.commands) {
      return;
    }
    const stateTopic = getStateTopicFromCommandTopic(topic, this.configuration.topic);
    if (!stateTopic) {
      return;
    }
    if (!isHassInstallPayload(payload)) {
      this.log.debug(`Ignoring hass command message on [${topic}] with unexpected payload`);
      return;
    }

    // Explicit `Container` annotation on the callback param pins the generic
    // inference for `resolveHassCommandContainer<C>` — `getContainers()`'s
    // return type is itself inferred (no explicit annotation upstream in
    // store/container.ts), and leaving this callback's parameter untyped
    // causes TS to fall back to `C = unknown` here.
    const resolution = resolveHassCommandContainer(
      containerStore.getContainers({}),
      stateTopic,
      (container: Container) => this.getContainerStateTopic({ container }),
    );
    if (resolution.status === 'not-found') {
      this.log.debug(`No tracked container for hass command topic [${topic}]`);
      return;
    }
    if (resolution.status === 'ambiguous') {
      this.log.warn(
        `Ambiguous hass command topic [${topic}] matches ${resolution.containers.length} containers; ignoring.`,
      );
      return;
    }

    const container = resolution.container;
    // #491 — a container excluded from this trigger (mustTrigger()=false)
    // never gets a discovery entity/state publish, so an Install command
    // addressed to it must not drive an update either.
    if (!this.isContainerAllowed(container)) {
      this.log.warn(
        `Ignoring hass install command for [${container.name}]: container is excluded from this trigger`,
      );
      return;
    }
    // The server-wide `containeractions` switch gates every write to a container, so a
    // broker publisher must not be able to queue an update once an operator turns it off.
    if (!areContainerActionsEnabled()) {
      this.log.warn(
        `Ignoring hass install command for [${container.name}]: container actions are disabled`,
      );
      return;
    }
    const rateLimitKey = this.getContainerId(container) ?? stateTopic;
    if (!this.commandRateLimiter.tryConsume(rateLimitKey)) {
      this.log.warn(`Ignoring hass command for [${container.name}]: rate limited`);
      return;
    }

    try {
      const accepted = await requestContainerUpdate(container);
      this.log.info(
        `Accepted hass install command for container [${container.name}] (operation ${accepted.operationId})`,
      );
      recordAuditEvent({
        action: 'mqtt-command-update',
        container,
        status: 'success',
        details: `operation ${accepted.operationId}`,
      });
    } catch (error: unknown) {
      if (error instanceof UpdateRequestError) {
        this.log.info(
          `Hass install command rejected for container [${container.name}] (${error.message})`,
        );
        recordAuditEvent({
          action: 'mqtt-command-update',
          container,
          status: 'error',
          details: error.message,
        });
        return;
      }
      const message = getErrorMessage(error);
      this.log.warn(
        `Unexpected error handling hass install command for container [${container.name}] (${message})`,
      );
      recordAuditEvent({
        action: 'mqtt-command-update',
        container,
        status: 'error',
        details: 'Unexpected error',
      });
    }
  }

  /**
   * Handle a press of a per-container button (`hass.buttons`). Every outcome
   * that has a resolvable container is reported on the button's result topic
   * (its `json_attributes_topic`), so a refused press explains itself in Home
   * Assistant instead of silently doing nothing. "Update now" goes through
   * `requestContainerUpdate`, the same admission path as a manual update from
   * the UI, so approval, exclusion and threshold rules reject it the same way.
   */
  private async handleButtonCommand(
    topic: string,
    payload: Buffer,
    { stateTopic, action }: { stateTopic: string; action: HassButtonAction },
  ): Promise<void> {
    if (!isHassButtonPressPayload(payload)) {
      this.log.debug(`Ignoring hass button message on [${topic}] with unexpected payload`);
      return;
    }
    const resolution = resolveHassCommandContainer(
      containerStore.getContainers({}),
      stateTopic,
      (container: Container) => this.getContainerStateTopic({ container }),
    );
    if (resolution.status === 'not-found') {
      this.log.debug(`No tracked container for hass button topic [${topic}]`);
      return;
    }
    if (resolution.status === 'ambiguous') {
      this.log.warn(
        `Ambiguous hass button topic [${topic}] matches ${resolution.containers.length} containers; ignoring.`,
      );
      await this.publishButtonResult(stateTopic, action, {
        status: 'refused',
        reason: 'Button topic matches more than one container',
      });
      return;
    }

    const container = resolution.container;
    if (!this.isContainerAllowed(container)) {
      this.log.warn(
        `Ignoring hass ${action} button for [${container.name}]: container is excluded from this trigger`,
      );
      await this.publishButtonResult(stateTopic, action, {
        status: 'refused',
        reason: 'Container is excluded from this trigger',
      });
      return;
    }
    if (action === 'update' && !areContainerActionsEnabled()) {
      this.log.warn(
        `Ignoring hass update button for [${container.name}]: container actions are disabled`,
      );
      await this.publishButtonResult(stateTopic, action, {
        status: 'refused',
        reason: 'Container actions are disabled',
      });
      return;
    }
    // "Update now" shares the install command's rate-limit key so the two
    // controls cannot double-start one update; "check" has its own.
    const baseRateLimitKey = this.getContainerId(container) ?? stateTopic;
    const rateLimitKey = action === 'check' ? `${baseRateLimitKey}:check` : baseRateLimitKey;
    if (!this.commandRateLimiter.tryConsume(rateLimitKey)) {
      this.log.warn(`Ignoring hass ${action} button for [${container.name}]: rate limited`);
      await this.publishButtonResult(stateTopic, action, {
        status: 'refused',
        reason: 'Rate limited, try again shortly',
      });
      return;
    }

    if (action === 'check') {
      await this.runCheckButton(container, stateTopic);
    } else {
      await this.runUpdateButton(container, stateTopic);
    }
  }

  private async runCheckButton(container: Container, stateTopic: string): Promise<void> {
    try {
      const watcherId = `${container.agent ? `${container.agent}.` : ''}docker.${container.watcher}`;
      const watcher = registry.getState().watcher[watcherId] as HassCheckWatcher | undefined;
      if (!watcher) {
        await this.publishButtonResult(stateTopic, 'check', {
          status: 'error',
          reason: 'No watcher found for this container',
        });
        return;
      }
      let containerToWatch = container;
      if (typeof watcher.getContainers === 'function') {
        const found = (await watcher.getContainers()).find(
          (candidate) => candidate.id === container.id,
        );
        if (!found) {
          await this.publishButtonResult(stateTopic, 'check', {
            status: 'error',
            reason: 'Container not found',
          });
          return;
        }
        containerToWatch = found;
      }
      const report = await watcher.watchContainer(containerToWatch, { emitBatchEvent: true });
      const checked = report?.container;
      const updateAvailable = checked?.updateAvailable === true;
      // A superseded result was thrown away, so nothing was checked.
      if (report?.superseded) {
        this.log.warn(`Hass check button result was superseded for container [${container.name}]`);
        await this.publishButtonResult(stateTopic, 'check', {
          status: 'error',
          reason: 'Container changed during the check, try again',
        });
        return;
      }
      // The watcher does not throw on a failed lookup, it reports it on the container.
      if (!checked || checked.error) {
        this.log.warn(
          `Hass check button failed for container [${container.name}] (${checked?.error?.message ?? 'no report'})`,
        );
        await this.publishButtonResult(stateTopic, 'check', {
          status: 'error',
          // The raw message stays in the log: it can carry registry details.
          reason: 'Update check failed',
          // A newer tag can be found even when its digest lookup then fails.
          ...(updateAvailable ? { update_available: true } : {}),
        });
        return;
      }
      this.log.info(`Hass check button completed for container [${container.name}]`);
      await this.publishButtonResult(stateTopic, 'check', {
        status: 'checked',
        update_available: updateAvailable,
      });
    } catch (error: unknown) {
      this.log.warn(
        `Unexpected error handling hass check button for container [${container.name}] (${getErrorMessage(error)})`,
      );
      await this.publishButtonResult(stateTopic, 'check', {
        status: 'error',
        reason: 'Update check failed',
      });
    }
  }

  private async runUpdateButton(container: Container, stateTopic: string): Promise<void> {
    try {
      const accepted = await requestContainerUpdate(container);
      this.log.info(
        `Accepted hass update button for container [${container.name}] (operation ${accepted.operationId})`,
      );
      recordAuditEvent({
        action: 'mqtt-command-update',
        container,
        status: 'success',
        details: `operation ${accepted.operationId}`,
      });
      await this.publishButtonResult(stateTopic, 'update', {
        status: 'accepted',
        operation_id: accepted.operationId,
      });
    } catch (error: unknown) {
      if (error instanceof UpdateRequestError) {
        this.log.info(
          `Hass update button rejected for container [${container.name}] (${error.message})`,
        );
        recordAuditEvent({
          action: 'mqtt-command-update',
          container,
          status: 'error',
          details: error.message,
        });
        await this.publishButtonResult(stateTopic, 'update', {
          status: 'refused',
          reason: error.message,
        });
        return;
      }
      this.log.warn(
        `Unexpected error handling hass update button for container [${container.name}] (${getErrorMessage(error)})`,
      );
      recordAuditEvent({
        action: 'mqtt-command-update',
        container,
        status: 'error',
        details: 'Unexpected error',
      });
      await this.publishButtonResult(stateTopic, 'update', {
        status: 'error',
        reason: 'Unexpected error',
      });
    }
  }

  private async publishButtonResult(
    stateTopic: string,
    action: HassButtonAction,
    result: Record<string, unknown>,
  ): Promise<void> {
    const warn = (error: unknown) => {
      this.log.warn(`Failed to publish hass button result (${getErrorMessage(error)})`);
    };
    try {
      // A callback, not an await: while offline the publish stays pending.
      this.client.publish(
        getHassButtonResultTopic(stateTopic, action),
        JSON.stringify({ ...result, at: new Date().toISOString() }),
        { retain: true },
        (error) => {
          if (error) {
            warn(error);
          }
        },
      );
    } catch (error: unknown) {
      warn(error);
    }
  }

  private getContainerId(container: { id?: unknown }) {
    if (typeof container?.id !== 'string' || container.id === '') {
      return undefined;
    }
    return container.id;
  }

  // #491 — a stable per-container key for cleanedExcludedContainerKeys.
  // Falls back to the state topic when the container has no id (mirrors
  // the rate-limit key fallback in handleCommandMessage).
  private getContainerSyncKey(container): string {
    return this.getContainerId(container) ?? this.getContainerStateTopic({ container });
  }

  private getContainerStateTopicFromName({
    watcherName,
    containerName,
    agentName,
  }: {
    watcherName: string;
    containerName: string;
    agentName?: string;
  }) {
    return getContainerStateTopicFromName({
      baseTopic: this.configuration.topic,
      watcherName,
      containerName,
      agentName,
      agentTopicSegment: this.configuration.hass.agenttopicsegment,
    });
  }

  private getWatcherTopicPrefix({
    watcherName,
    agentName,
  }: {
    watcherName: string;
    agentName?: string;
  }) {
    // #386 — agent segment inserted only when the flag is on and the agent is
    // non-empty; the rule itself lives in topics.ts so Mqtt.ts shares it.
    return getWatcherTopicPrefix({
      baseTopic: this.configuration.topic,
      watcherName,
      agentName,
      agentTopicSegment: this.configuration.hass.agenttopicsegment,
    });
  }

  private getStaleContainerStateTopics({
    container,
    currentStateTopic,
  }: {
    container: { id?: unknown; name?: unknown; watcher?: unknown; agent?: unknown };
    currentStateTopic: string;
  }) {
    const staleStateTopics = new Set<string>();
    const watcherName = typeof container?.watcher === 'string' ? container.watcher : '';
    if (watcherName === '') {
      return [];
    }

    // #386 — pass agent so stale topics use the same namespace as the current one
    const agentName = normalizeAgentValue(container.agent);

    const containerId = this.getContainerId(container);
    if (containerId) {
      const trackedStateTopic = this.containerStateTopicById.get(containerId);
      if (trackedStateTopic && trackedStateTopic !== currentStateTopic) {
        staleStateTopics.add(trackedStateTopic);
      }
    }

    for (const staleContainerName of getStaleSanitizedContainerNameCandidates(container)) {
      const staleStateTopic = this.getContainerStateTopicFromName({
        watcherName,
        containerName: staleContainerName,
        agentName,
      });
      if (staleStateTopic !== currentStateTopic) {
        staleStateTopics.add(staleStateTopic);
      }
    }

    return Array.from(staleStateTopics);
  }

  private getActiveContainerStateTopicsForWatcher({
    watcherName,
    excludingContainerId,
    agentValue,
  }: {
    watcherName: string;
    excludingContainerId?: string;
    agentValue?: string | undefined;
  }) {
    if (watcherName === '') {
      return new Set<string>();
    }

    try {
      return new Set<string>(
        containerStore
          .getContainers({ watcher: watcherName })
          .filter(
            (storedContainer) => this.getContainerId(storedContainer) !== excludingContainerId,
          )
          // #386 — when flag is on, only match containers belonging to the same agent
          .filter((storedContainer) => {
            if (!this.configuration.hass.agenttopicsegment) {
              return true;
            }
            return normalizeAgentValue(storedContainer.agent) === normalizeAgentValue(agentValue);
          })
          .map((storedContainer) => this.getContainerStateTopic({ container: storedContainer })),
      );
    } catch {
      return new Set<string>();
    }
  }

  private getTrackedContainerStateTopicsForWatcher({
    watcherName,
    excludingContainerId,
    agentValue,
  }: {
    watcherName: string;
    excludingContainerId?: string;
    agentValue?: string | undefined;
  }): Set<string> {
    if (watcherName === '') {
      return new Set<string>();
    }

    const agentName = this.configuration.hass.agenttopicsegment
      ? normalizeAgentValue(agentValue)
      : undefined;
    const watcherTopicPrefix = `${this.getWatcherTopicPrefix({ watcherName, agentName })}/`;

    return new Set<string>(
      Array.from(this.containerStateTopicById.entries())
        .filter(([containerId]) => containerId !== excludingContainerId)
        .map(([, stateTopic]) => stateTopic)
        .filter((stateTopic) => stateTopic.startsWith(watcherTopicPrefix)),
    );
  }

  private async removeDiscoveryTopics({
    kind,
    stateTopics,
  }: {
    kind: string;
    stateTopics: string[];
  }) {
    for (const stateTopic of stateTopics) {
      await this.removeSensor({
        discoveryTopic: this.getDiscoveryTopic({
          kind,
          topic: stateTopic,
        }),
      });
    }
  }

  private trackContainerStateTopic(container: { id?: unknown }, stateTopic: string) {
    const containerId = this.getContainerId(container);
    if (!containerId) {
      return;
    }
    if (this.containerStateTopicById.has(containerId)) {
      this.containerStateTopicById.delete(containerId);
    }
    this.containerStateTopicById.set(containerId, stateTopic);
    this.enforceContainerStateTopicTrackLimit();
  }

  private enforceContainerStateTopicTrackLimit() {
    const overLimitBy = this.containerStateTopicById.size - HASS_CONTAINER_STATE_TOPIC_TRACK_LIMIT;
    if (overLimitBy <= 0) {
      return;
    }

    let removedEntries = 0;
    for (const trackedContainerId of this.containerStateTopicById.keys()) {
      this.containerStateTopicById.delete(trackedContainerId);
      removedEntries += 1;
      if (removedEntries >= overLimitBy) {
        break;
      }
    }
  }

  private clearTrackedContainerStateTopic(container: { id?: unknown }) {
    const containerId = this.getContainerId(container);
    if (!containerId) {
      return;
    }
    this.containerStateTopicById.delete(containerId);
  }

  // #386 / DEPRECATIONS.md "Agent-less Home Assistant MQTT topic layout" —
  // the agent-segmented layout is the default as of v1.7.0. This only warns
  // when someone has explicitly opted back out (HASS_AGENTTOPICSEGMENT=false)
  // and more than one distinct agent shares the watcher name, since that
  // explicit opt-out is what re-creates the topic/sensor collision across
  // agents that the segmented layout exists to prevent.
  private warnIfAgentlessHassTopicLayoutCollides(container: { watcher?: unknown }) {
    if (this.configuration.hass.agenttopicsegment) {
      return;
    }
    const watcherName = typeof container?.watcher === 'string' ? container.watcher : '';
    if (!watcherName || warnedAgentlessHassTopicLayoutWatchers.has(watcherName)) {
      return;
    }
    const distinctAgents = new Set(
      containerStore
        .getContainers({ watcher: watcherName })
        .map((c) => normalizeAgentValue(c.agent) ?? ''),
    );
    if (distinctAgents.size <= 1) {
      return;
    }
    warnedAgentlessHassTopicLayoutWatchers.add(watcherName);
    this.log.warn(
      `Multiple agents share watcher name "${watcherName}" but HASS_AGENTTOPICSEGMENT=false has opted out of the Home Assistant MQTT agent topic segment, so their topics/sensors will collide. The segmented layout is the default since v1.7.0; remove the explicit DD_NOTIFICATION_MQTT_<name>_HASS_AGENTTOPICSEGMENT=false override to resolve the collision.`,
    );
  }

  private enqueueContainerSync(
    container: Container | ContainerLifecycleEventPayload,
    sync: () => Promise<void> | void,
  ): Promise<void> {
    const containerKey = this.getContainerSyncKey(container);
    const previousSync = this.containerSyncQueueByKey.get(containerKey) ?? Promise.resolve();
    const nextSync = previousSync
      .catch(() => undefined)
      .then(() => {
        if (!this.acceptingProviderWork) {
          return;
        }
        return sync();
      });
    let trackedSync: Promise<void>;
    trackedSync = nextSync.finally(() => {
      if (this.containerSyncQueueByKey.get(containerKey) === trackedSync) {
        this.containerSyncQueueByKey.delete(containerKey);
      }
    });
    this.containerSyncQueueByKey.set(containerKey, trackedSync);
    return trackedSync;
  }

  private isolateContainerSync(
    container: Container | ContainerLifecycleEventPayload,
    sync: () => Promise<void> | void,
  ): Promise<void> {
    return this.trackProviderWork(() =>
      this.enqueueContainerSync(container, sync).catch((error: unknown) => {
        this.log.warn(
          `Failed to sync hass discovery for container [${container.name}] (${getErrorMessage(error)})`,
        );
      }),
    );
  }

  /**
   * Sync a container's hass sensor with this trigger's mustTrigger gating
   * (rollback/agent scoping plus dd.notification.include/exclude). A
   * container the trigger does not cover must not get a discovery entity
   * whose state topic never receives a publish — that leaves a permanent
   * "Unknown" ghost entity in HA (#491). Any entity created before the
   * container became excluded (including one retained in HA from a
   * previous run) is cleaned up the first time the container is seen here.
   * @param container
   * @returns {Promise<void>}
   */
  private syncContainerSensor(container) {
    if (this.isContainerAllowed(container)) {
      this.cleanedExcludedContainerKeys.delete(this.getContainerSyncKey(container));
      return this.addContainerSensor(container);
    }

    const containerKey = this.getContainerSyncKey(container);
    // Already cleaned: the aggregates ignore excluded containers, so there is
    // nothing to refresh and the removal is not repeated.
    if (this.cleanedExcludedContainerKeys.has(containerKey)) {
      this.log.debug(
        `Skip hass sensor sync for excluded container [${this.getContainerStateTopic({ container })}]`,
      );
      return;
    }
    this.cleanedExcludedContainerKeys.add(containerKey);
    return this.removeContainerSensor(container).catch((error) => {
      // A failed removal must not mark the container cleaned — leaving the
      // key in the set here would make every later event skip cleanup
      // forever, so drop it and let the next event retry.
      this.cleanedExcludedContainerKeys.delete(containerKey);
      throw error;
    });
  }

  /**
   * Add container sensor.
   * @param container
   * @returns {Promise<void>}
   */
  async addContainerSensor(container) {
    this.warnIfAgentlessHassTopicLayoutCollides(container);
    const containerStateSensor = {
      kind: 'update',
      topic: this.getContainerStateTopic({ container }),
    };
    const staleStateTopics = this.getStaleContainerStateTopics({
      container,
      currentStateTopic: containerStateSensor.topic,
    });
    const entityPictureOverride = resolveEntityPictureOverride(container);
    // roadmap 7.8 — the update entity is the only per-container entity there
    // is. Everything else published from this class (global counts, watcher
    // counts, watcher running status) is drydock-level and keeps the shared
    // drydock device.
    const containerDevice = this.configuration.hass.devicepercontainer
      ? getHaContainerDevice(container, containerStateSensor.topic)
      : undefined;
    this.log.info(`Add hass container update sensor [${containerStateSensor.topic}]`);
    if (this.configuration.hass.discovery) {
      await this.removeDiscoveryTopics({
        kind: containerStateSensor.kind,
        stateTopics: staleStateTopics,
      });
      await this.publishDiscoveryMessage({
        discoveryTopic: this.getDiscoveryTopic({
          kind: containerStateSensor.kind,
          topic: containerStateSensor.topic,
        }),
        kind: containerStateSensor.kind,
        stateTopic: containerStateSensor.topic,
        // HA sets `has_entity_name` on every discovered entity, so an entity
        // that belongs to a device is displayed as "<device name> <entity
        // name>". Keeping the container's display name on both would render
        // every container as "nginx nginx". A null entity name is HA's
        // documented marker for "this entity is the device's main feature",
        // which is exactly what the update entity is here: the friendly name
        // becomes the device name on its own. Without a per-container device
        // the entity name is still the display name, prefixed by "drydock" as
        // it always has been.
        name: containerDevice ? null : container.displayName,
        icon: sanitizeIcon(container.displayIcon),
        entityPicture: entityPictureOverride,
        uniqueId: getHassUniqueId(container),
        device: containerDevice,
        options: {
          force_update: true,
          value_template: HASS_ENTITY_VALUE_TEMPLATE,
          latest_version_topic: containerStateSensor.topic,
          latest_version_template: HASS_LATEST_VERSION_TEMPLATE,
          release_url: container.result?.link ?? container.result?.releaseNotes?.url,
          release_summary: buildHassReleaseSummary(container.result?.releaseNotes),
          json_attributes_topic: containerStateSensor.topic,
          // #210 — advertise the Install button ONLY when a command subscription
          // is actually live (commandSubscriptionActive), not merely when the config
          // flag is on: otherwise a broker that rejects subscribe would leave a
          // clickable button whose clicks go to a topic we never listen on.
          // command_topic and payload_install are always published together (HA has
          // no default for payload_install, so command_topic alone renders a broken
          // button); retain/qos are pinned explicitly since users can override them.
          ...(this.configuration.hass.commands && this.commandSubscriptionActive
            ? {
                command_topic: getHassCommandTopicFromStateTopic(containerStateSensor.topic),
                payload_install: HASS_INSTALL_PAYLOAD,
                qos: HASS_COMMAND_QOS,
                retain: false,
              }
            : {}),
        },
      });
    }
    if (this.configuration.hass.discovery) {
      await this.syncContainerButtons({
        container,
        stateTopic: containerStateSensor.topic,
        staleStateTopics,
        device: containerDevice,
      });
    }
    this.trackContainerStateTopic(container, containerStateSensor.topic);
    await this.updateContainerSensors(container);
  }

  private areButtonsAdvertised(): boolean {
    return this.configuration.hass.buttons === true && this.commandSubscriptionActive;
  }

  /**
   * Publish the "check for updates" and "update now" button entities, or clear
   * their retained configs for the stale alias topics. Advertised only while the
   * command subscription is live, for the same reason as the Install button.
   */
  private async syncContainerButtons({
    container,
    stateTopic,
    staleStateTopics,
    device,
  }: {
    container: Container;
    stateTopic: string;
    staleStateTopics: string[];
    device?: Record<string, unknown>;
  }) {
    if (!this.areButtonsAdvertised()) {
      return;
    }
    for (const action of HASS_BUTTON_ACTIONS) {
      await this.removeDiscoveryTopics({
        kind: 'button',
        stateTopics: staleStateTopics.map((stale) => `${stale}/${action}`),
      });
      const label = action === 'check' ? 'Check for updates' : 'Update now';
      await this.publishDiscoveryMessage({
        discoveryTopic: this.getDiscoveryTopic({
          kind: 'button',
          topic: `${stateTopic}/${action}`,
        }),
        kind: 'button',
        stateTopic: `${stateTopic}/${action}`,
        name: device ? label : `${container.displayName} ${label.toLowerCase()}`,
        icon: action === 'check' ? 'mdi:refresh' : 'mdi:download',
        uniqueId: `${getHassUniqueId(container)}_${action}`,
        device,
        options: {
          // A button has no state to read; these keys would be rejected as extras.
          state_topic: undefined,
          entity_picture: undefined,
          command_topic: getHassButtonCommandTopic(stateTopic, action),
          payload_press: HASS_BUTTON_PRESS_PAYLOAD,
          qos: HASS_COMMAND_QOS,
          retain: false,
          json_attributes_topic: getHassButtonResultTopic(stateTopic, action),
          ...(action === 'update' ? { device_class: 'update' } : {}),
        },
      });
    }
  }

  /**
   * Remove container sensor.
   * @param container
   * @returns {Promise<void>}
   */
  async removeContainerSensor(container) {
    const containerStateSensor = {
      kind: 'update',
      topic: this.getContainerStateTopic({ container }),
    };
    const staleStateTopics = this.getStaleContainerStateTopics({
      container,
      currentStateTopic: containerStateSensor.topic,
    });
    const stateTopicsToRemove = [
      containerStateSensor.topic,
      ...staleStateTopics.filter((stateTopic) => stateTopic !== containerStateSensor.topic),
    ];
    if (this.configuration.hass.discovery) {
      const watcherName = typeof container.watcher === 'string' ? container.watcher : '';
      const excludingContainerId = this.getContainerId(container);
      const replacementExpected = container.replacementExpected === true;
      // #386 — forward agent so cleanup is scoped to the same agent namespace
      const agentValue = normalizeAgentValue(container.agent);
      const activeFromStore = this.getActiveContainerStateTopicsForWatcher({
        watcherName,
        excludingContainerId,
        agentValue,
      });
      const trackedLocally = this.getTrackedContainerStateTopicsForWatcher({
        watcherName,
        excludingContainerId,
        agentValue,
      });
      const activeStateTopics = new Set<string>();
      for (const topic of activeFromStore) activeStateTopics.add(topic);
      for (const topic of trackedLocally) activeStateTopics.add(topic);
      const discoveryStateTopicsToRemove = stateTopicsToRemove.filter((stateTopic) => {
        if (replacementExpected && stateTopic === containerStateSensor.topic) {
          return false;
        }
        return !activeStateTopics.has(stateTopic);
      });
      const staleAliasTopicsToRemove = discoveryStateTopicsToRemove.filter(
        (stateTopic) => stateTopic !== containerStateSensor.topic,
      );

      if (discoveryStateTopicsToRemove.includes(containerStateSensor.topic)) {
        this.log.info(`Remove hass container update sensor [${containerStateSensor.topic}]`);
      } else if (staleAliasTopicsToRemove.length > 0) {
        this.log.info(
          `Preserve canonical hass container update sensor [${containerStateSensor.topic}]; removing stale alias topics [${staleAliasTopicsToRemove.join(', ')}]`,
        );
      } else {
        this.log.info(`Skip hass container update sensor removal [${containerStateSensor.topic}]`);
      }

      await this.removeDiscoveryTopics({
        kind: containerStateSensor.kind,
        stateTopics: discoveryStateTopicsToRemove,
      });
      for (const action of HASS_BUTTON_ACTIONS) {
        await this.removeDiscoveryTopics({
          kind: 'button',
          stateTopics: discoveryStateTopicsToRemove.map((stateTopic) => `${stateTopic}/${action}`),
        });
      }
    }
    this.clearTrackedContainerStateTopic(container);
    await this.updateContainerSensors(container);
  }

  async updateContainerSensors(container) {
    const nextSync = this.aggregateSensorSync
      .catch(() => undefined)
      .then(() => this.updateContainerSensorsNow(container));
    this.aggregateSensorSync = nextSync;
    return nextSync;
  }

  private async updateContainerSensorsNow(container) {
    const containerAgentName = normalizeAgentValue(container.agent);
    const watcherSensorPrefix = this.getWatcherTopicPrefix({
      watcherName: container.watcher,
      agentName: containerAgentName,
    });

    // Sensor topics and kinds
    const totalCountSensor = {
      kind: 'sensor',
      topic: `${this.configuration.topic}/total_count`,
    };
    const totalUpdateCountSensor = {
      kind: 'sensor',
      topic: `${this.configuration.topic}/update_count`,
    };
    const totalUpdateStatusSensor = {
      kind: 'binary_sensor',
      topic: `${this.configuration.topic}/update_status`,
    };
    const watcherTotalCountSensor = {
      kind: 'sensor',
      topic: `${watcherSensorPrefix}/total_count`,
    };
    const watcherUpdateCountSensor = {
      kind: 'sensor',
      topic: `${watcherSensorPrefix}/update_count`,
    };
    const watcherUpdateStatusSensor = {
      kind: 'binary_sensor',
      topic: `${watcherSensorPrefix}/update_status`,
    };

    // Discovery topics
    const totalCountDiscoveryTopic = this.getDiscoveryTopic({
      kind: totalCountSensor.kind,
      topic: totalCountSensor.topic,
    });
    const totalUpdateCountDiscoveryTopic = this.getDiscoveryTopic({
      kind: totalUpdateCountSensor.kind,
      topic: totalUpdateCountSensor.topic,
    });
    const totalUpdateStatusDiscoveryTopic = this.getDiscoveryTopic({
      kind: totalUpdateStatusSensor.kind,
      topic: totalUpdateStatusSensor.topic,
    });
    const watcherTotalCountDiscoveryTopic = this.getDiscoveryTopic({
      kind: watcherTotalCountSensor.kind,
      topic: watcherTotalCountSensor.topic,
    });
    const watcherUpdateCountDiscoveryTopic = this.getDiscoveryTopic({
      kind: watcherUpdateCountSensor.kind,
      topic: watcherUpdateCountSensor.topic,
    });
    const watcherUpdateStatusDiscoveryTopic = this.getDiscoveryTopic({
      kind: watcherUpdateStatusSensor.kind,
      topic: watcherUpdateStatusSensor.topic,
    });

    // Publish discovery messages
    if (this.configuration.hass.discovery) {
      await this.publishDiscoveryMessage({
        discoveryTopic: totalCountDiscoveryTopic,
        stateTopic: totalCountSensor.topic,
        kind: totalCountSensor.kind,
        name: 'Total container count',
      });
      await this.publishDiscoveryMessage({
        discoveryTopic: totalUpdateCountDiscoveryTopic,
        stateTopic: totalUpdateCountSensor.topic,
        kind: totalUpdateCountSensor.kind,
        name: 'Total container update count',
      });
      await this.publishDiscoveryMessage({
        discoveryTopic: totalUpdateStatusDiscoveryTopic,
        stateTopic: totalUpdateStatusSensor.topic,
        kind: totalUpdateStatusSensor.kind,
        name: 'Total container update status',
        options: {
          payload_on: true.toString(),
          payload_off: false.toString(),
        },
      });
      await this.publishDiscoveryMessage({
        discoveryTopic: watcherTotalCountDiscoveryTopic,
        stateTopic: watcherTotalCountSensor.topic,
        kind: watcherTotalCountSensor.kind,
        name: `Watcher ${container.watcher} container count`,
      });
      await this.publishDiscoveryMessage({
        discoveryTopic: watcherUpdateCountDiscoveryTopic,
        stateTopic: watcherUpdateCountSensor.topic,
        kind: watcherUpdateCountSensor.kind,
        name: `Watcher ${container.watcher} container update count`,
      });
      await this.publishDiscoveryMessage({
        discoveryTopic: watcherUpdateStatusDiscoveryTopic,
        stateTopic: watcherUpdateStatusSensor.topic,
        kind: watcherUpdateStatusSensor.kind,
        name: `Watcher ${container.watcher} container update status`,
        options: {
          payload_on: true.toString(),
          payload_off: false.toString(),
        },
      });
    }

    // Count only the containers this trigger covers. An excluded container has
    // no sensor of its own, so it must not feed the aggregates either.
    // Raw (uncloned, read-only) view: only agent, updateAvailable and the
    // fields the include/exclude predicate reads are used, so skip the
    // per-call clone and env redaction of getContainers().
    const allowedContainers = containerStore
      .getContainersRaw()
      .filter((c) => this.isContainerAllowed(c));
    const totalCount = allowedContainers.length;
    const updateCount = allowedContainers.filter((c) => c.updateAvailable).length;

    // Count the allowed containers belonging to the current watcher (scoped by agent when flag is on)
    let watcherContainers = containerStore
      .getContainersRaw({ watcher: container.watcher })
      .filter((c) => this.isContainerAllowed(c));
    if (this.configuration.hass.agenttopicsegment) {
      // #386 — filter by agent to avoid cross-agent contamination on shared watcher names
      watcherContainers = watcherContainers.filter(
        (c) => normalizeAgentValue(c.agent) === containerAgentName,
      );
    }
    const watcherTotalCount = watcherContainers.length;
    const watcherUpdateCount = watcherContainers.filter((c) => c.updateAvailable).length;

    // Publish sensors
    await this.updateSensor({
      topic: totalCountSensor.topic,
      value: totalCount,
    });
    await this.updateSensor({
      topic: totalUpdateCountSensor.topic,
      value: updateCount,
    });
    await this.updateSensor({
      topic: totalUpdateStatusSensor.topic,
      value: updateCount > 0,
    });
    await this.updateSensor({
      topic: watcherTotalCountSensor.topic,
      value: watcherTotalCount,
    });
    await this.updateSensor({
      topic: watcherUpdateCountSensor.topic,
      value: watcherUpdateCount,
    });
    await this.updateSensor({
      topic: watcherUpdateStatusSensor.topic,
      value: watcherUpdateCount > 0,
    });

    // Delete watcher sensors when watcher does not exist anymore
    if (watcherTotalCount === 0 && this.configuration.hass.discovery) {
      await this.removeSensor({
        discoveryTopic: watcherTotalCountDiscoveryTopic,
      });
      await this.removeSensor({
        discoveryTopic: watcherUpdateCountDiscoveryTopic,
      });
      await this.removeSensor({
        discoveryTopic: watcherUpdateStatusDiscoveryTopic,
      });
    }
  }

  async updateWatcherSensors({ watcher, isRunning }) {
    const watcherStatusTopicPrefix = this.getWatcherTopicPrefix({
      watcherName: watcher.name,
      agentName: normalizeAgentValue(watcher.agent),
    });
    const watcherStatusSensor = {
      kind: 'binary_sensor',
      topic: `${watcherStatusTopicPrefix}/running`,
    };
    const watcherStatusDiscoveryTopic = this.getDiscoveryTopic({
      kind: watcherStatusSensor.kind,
      topic: watcherStatusSensor.topic,
    });

    // Publish discovery messages
    if (this.configuration.hass.discovery) {
      await this.publishDiscoveryMessage({
        discoveryTopic: watcherStatusDiscoveryTopic,
        stateTopic: watcherStatusSensor.topic,
        kind: watcherStatusSensor.kind,
        options: {
          payload_on: true.toString(),
          payload_off: false.toString(),
        },
        name: `Watcher ${watcher.name} running status`,
      });
    }

    // Publish sensors
    await this.updateSensor({
      topic: watcherStatusSensor.topic,
      value: isRunning,
    });
  }

  private isolateWatcherSync(watcher, isRunning: boolean): Promise<void> {
    return this.trackProviderWork(() =>
      this.updateWatcherSensors({ watcher, isRunning }).catch((error: unknown) => {
        this.log.warn(
          `Failed to sync hass discovery for watcher [${watcher.name}] (${getErrorMessage(error)})`,
        );
      }),
    );
  }

  private trackProviderWork(start: () => Promise<void>): Promise<void> {
    if (!this.acceptingProviderWork) {
      return Promise.resolve();
    }
    const work = start();
    this.providerWork.add(work);
    void work.finally(() => this.providerWork.delete(work));
    return work;
  }

  /**
   * Publish a discovery message.
   * @param discoveryTopic
   * @param stateTopic
   * @param kind
   * @param name
   * @param icon
   * @param entityPicture
   * @param options
   * @returns {Promise<*>}
   */
  async publishDiscoveryMessage({
    discoveryTopic,
    stateTopic,
    kind,
    name,
    icon,
    entityPicture,
    uniqueId,
    device,
    options = {},
  }: {
    discoveryTopic: string;
    stateTopic: string;
    kind: string;
    // `null` marks the entity as its device's main feature (HA's own naming
    // convention), so HA uses the device name alone as the friendly name
    // instead of concatenating the two. Anything else falls back to the
    // topic-derived entity id when empty, as it always has.
    name?: string | null;
    icon?: string;
    entityPicture?: string;
    // Per-container sensors pass the identity-derived id from
    // `getHassUniqueId` so `unique_id` survives a rename/recreate; the
    // aggregate total/watcher sensors below have no container identity to
    // derive from and fall back to the topic-derived entity id, same as
    // before.
    uniqueId?: string;
    // roadmap 7.8 — per-container entities pass their own device block so HA
    // nests them under a device per container; drydock-level entities pass
    // nothing and stay on the single shared drydock device, which is also
    // what every entity gets when `hass.devicepercontainer` is off.
    device?: Record<string, unknown>;
    options?: Record<string, unknown>;
  }) {
    const entityId = getHassEntityId(stateTopic);
    const legacyEntityId = stateTopic.replaceAll('/', '_');
    if (legacyEntityId !== entityId) {
      await this.client.publish(
        `${this.configuration.hass.prefix}/${kind}/${legacyEntityId}/config`,
        '',
        { retain: true },
      );
    }
    return this.client.publish(
      discoveryTopic,
      JSON.stringify({
        unique_id: uniqueId ?? legacyEntityId,
        default_entity_id: `${kind}.${entityId}`,
        name: name === null ? null : name || entityId,
        device: device ?? getHaDevice(),
        icon: icon || sanitizeIcon('mdi:docker'),
        entity_picture: entityPicture || resolveEntityPicture(icon),
        state_topic: stateTopic,
        availability_topic: getAvailabilityTopic(this.configuration.topic),
        payload_available: HASS_AVAILABILITY_ONLINE,
        payload_not_available: HASS_AVAILABILITY_OFFLINE,
        ...options,
      }),
      {
        retain: true,
      },
    );
  }

  /**
   * Publish an empty message to discovery topic to remove the sensor.
   * @param discoveryTopic
   * @returns {Promise<*>}
   */
  async removeSensor({ discoveryTopic }) {
    return this.client.publish(discoveryTopic, '', {
      retain: true,
    });
  }

  /**
   * Publish a sensor message.
   * @param topic
   * @param value
   * @returns {Promise<*>}
   */
  async updateSensor({ topic, value }) {
    return this.client.publish(topic, value.toString(), { retain: true });
  }

  /**
   * Get container state topic. Identity-based (`getContainerIdentitySlug`) so
   * a rename or Compose recreate does not change it — see
   * `getLegacyContainerStateTopics` for the pre-v1.8 name-based shape this
   * replaces, still needed for the one-time post-upgrade discovery cleanup.
   * @param container
   * @return {string}
   */
  getContainerStateTopic({ container }) {
    return getContainerStateTopic({
      baseTopic: this.configuration.topic,
      container,
      agentTopicSegment: this.configuration.hass.agenttopicsegment,
    });
  }

  /**
   * The pre-v1.8 name-based state topic for a container, plus its
   * rename/recreate stale-name variants. Used only by the one-time
   * post-upgrade discovery cleanup in `resyncDiscovery`: whenever the
   * container carries Compose labels this always differs from the
   * identity-based topic `getContainerStateTopic` now returns, and it can
   * differ even without Compose labels if the container was renamed before
   * the upgrade.
   */
  private getLegacyContainerStateTopics(container: {
    id?: unknown;
    name?: unknown;
    watcher?: unknown;
    agent?: unknown;
  }): string[] {
    const watcherName = typeof container?.watcher === 'string' ? container.watcher : '';
    if (watcherName === '') {
      return [];
    }
    const agentName = normalizeAgentValue(container.agent);
    const legacyContainerNames = new Set<string>([
      getSanitizedCanonicalContainerName(container),
      ...getStaleSanitizedContainerNameCandidates(container),
    ]);
    return Array.from(legacyContainerNames).map((containerName) =>
      this.getContainerStateTopicFromName({ watcherName, containerName, agentName }),
    );
  }

  /**
   * The route this Hass instance's one-shot legacy-topic cleanup sweep
   * belongs to (roadmap 7-STORE slice 10 review finding 2). Two
   * discovery-enabled MQTT triggers sharing one store — different brokers or
   * topic layouts — must not share one cleanup marker.
   */
  private getIdentityTopicCleanupRouteKey(): string {
    return mqttHassStore.getHassIdentityTopicCleanupRouteKey({
      brokerUrl: this.configuration.url,
      baseTopic: this.configuration.topic,
      discoveryPrefix: this.configuration.hass.prefix,
      agentTopicSegment: this.configuration.hass.agenttopicsegment ?? false,
    });
  }

  /**
   * One-time post-upgrade cleanup (MQTT identity cut): publish an empty
   * retained message on every pre-v1.8 name-based discovery topic the
   * identity-based topic scheme replaces, so Home Assistant prunes the old
   * entity instead of leaving a duplicate "Unknown" ghost beside the new one.
   * Guarded by a `store_metadata` marker (`app/store/mqtt-hass.ts`), scoped
   * to this trigger's route (broker + base topic + discovery prefix +
   * agent-topic-segment mode), so it runs at most once ever per route, not
   * once per restart. A container-level publish failure is logged and
   * skipped, and — unlike a fully clean sweep — does NOT mark the route's
   * cleanup complete, so the next resync retries the containers that were
   * missed instead of leaving a permanent ghost entity behind (roadmap
   * 7-STORE slice 10 review finding 3).
   */
  private async cleanupLegacyIdentityTopics(containers: Container[]): Promise<void> {
    const routeKey = this.getIdentityTopicCleanupRouteKey();
    if (
      !this.configuration.hass.discovery ||
      mqttHassStore.hasRunHassIdentityTopicCleanup(routeKey)
    ) {
      return;
    }
    let sweepFullySucceeded = true;
    for (const container of containers) {
      try {
        const currentStateTopic = this.getContainerStateTopic({ container });
        const legacyStateTopics = this.getLegacyContainerStateTopics(container).filter(
          (stateTopic) => stateTopic !== currentStateTopic,
        );
        await this.removeDiscoveryTopics({ kind: 'update', stateTopics: legacyStateTopics });
      } catch (error: unknown) {
        sweepFullySucceeded = false;
        this.log.warn(
          `Failed to clean up legacy hass discovery topics for container [${container.name}] (${getErrorMessage(error)})`,
        );
      }
    }
    if (sweepFullySucceeded) {
      mqttHassStore.markHassIdentityTopicCleanupComplete(routeKey);
    }
  }

  /**
   * Get discovery topic for an entity topic.
   * @param kind
   * @param topic
   * @returns {string}
   */
  getDiscoveryTopic({ kind, topic }) {
    return `${this.configuration.hass.prefix}/${kind}/${getHassEntityId(topic)}/config`;
  }
}

export default Hass;
