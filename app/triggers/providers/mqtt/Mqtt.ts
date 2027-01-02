import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import mqtt, { type IClientOptions, type MqttClient } from 'mqtt';
import {
  registerContainerAdded,
  registerContainerUpdated,
  registerUpdateOperationChanged,
  type UpdateOperationChangedEventPayload,
} from '../../../event/index.js';
import { type Container, flatten } from '../../../model/container.js';
import type { NotificationOutboxEntry } from '../../../model/notification-outbox.js';
import { resolveConfiguredPath } from '../../../runtime/paths.js';
import * as containerStore from '../../../store/container.js';
import * as updateOperationStore from '../../../store/update-operation.js';
import { getErrorMessage } from '../../../util/error.js';
import Trigger, { getNotificationEvent, type TriggerConfiguration } from '../Trigger.js';
import {
  filterContainer,
  filterContainerInclude,
  HASS_ATTRIBUTE_PRESET_VALUES,
  HASS_ATTRIBUTE_PRESETS,
  type HassAttributePreset,
} from './filter.js';
import Hass from './Hass.js';
import {
  buildHassUpdateState,
  getHassUpdateProgress,
  HASS_UPDATE_STATE_KEY,
} from './hass-progress.js';
import {
  getAvailabilityTopic,
  getContainerStateTopic,
  HASS_AVAILABILITY_OFFLINE,
  HASS_AVAILABILITY_ONLINE,
} from './topics.js';

const containerDefaultTopic = 'dd/container';
const hassDefaultPrefix = 'homeassistant';
const hassAgentTopicSegmentDefault = true;
// roadmap 7.8 (#210) — one HA device per watched container, nested under the
// drydock device via `via_device`. Default-on for v1.8; `false` restores the
// pre-v1.8 layout where every entity hangs off the single drydock device.
const hassDevicePerContainerDefault = true;
// How long trigger() waits for a publish before counting it as failed.
const MQTT_PUBLISH_TIMEOUT_MS = 10_000;

function generateClientId() {
  return `dd_${randomBytes(4).toString('hex')}`;
}

interface MqttConfiguration extends TriggerConfiguration {
  url: string;
  topic: string;
  clientid: string;
  user?: string;
  password?: string;
  exclude: string;
  agenttopicsegment: boolean;
  hass: {
    enabled: boolean;
    prefix: string;
    discovery: boolean;
    agenttopicsegment: boolean;
    commands: boolean;
    buttons: boolean;
    devicepercontainer: boolean;
    attributes: HassAttributePreset;
    filter: {
      include: string;
      exclude: string;
    };
  };
  tls: {
    clientkey?: string;
    clientcert?: string;
    cachain?: string;
    rejectunauthorized: boolean;
  };
}

interface MqttFilterConfig {
  mode: 'include' | 'exclude';
  stage: 'container' | 'flattened';
  paths: string[];
}

function splitFilterPaths(value: string | undefined): string[] {
  if (!value) {
    return [];
  }
  return value
    .split(',')
    .map((path) => path.trim())
    .filter(Boolean);
}

/**
 * MQTT Trigger implementation
 */
class Mqtt extends Trigger<MqttConfiguration> {
  public configuration: MqttConfiguration = {
    url: '',
    topic: containerDefaultTopic,
    clientid: '',
    exclude: '',
    agenttopicsegment: false,
    hass: {
      enabled: false,
      prefix: hassDefaultPrefix,
      discovery: false,
      agenttopicsegment: hassAgentTopicSegmentDefault,
      commands: false,
      buttons: false,
      devicepercontainer: hassDevicePerContainerDefault,
      attributes: 'short',
      filter: {
        include: '',
        exclude: '',
      },
    },
    tls: {
      rejectunauthorized: true,
    },
  };
  private client!: MqttClient;
  private hass?: Hass;
  private unregisterContainerAdded?: () => void;
  private unregisterContainerUpdated?: () => void;
  private unregisterUpdateOperationChanged?: () => void;
  private connectListener?: () => void;

  /**
   * Force-close the connection to the previous broker so a re-init (broker
   * URL change, replaced broker) or a deregister doesn't leave the old client
   * reconnecting in the background next to the new one. Forced because a
   * replaced broker may never answer a graceful disconnect.
   */
  private endClient(): Promise<void> | undefined {
    if (this.connectListener) {
      this.client?.removeListener?.('connect', this.connectListener);
      this.connectListener = undefined;
    }
    return this.client?.endAsync?.(true).catch((error: unknown) => {
      this.log.warn(`Failed to close the previous MQTT connection (${getErrorMessage(error)})`);
    });
  }

  private clearContainerEventSubscriptions() {
    this.unregisterContainerAdded?.();
    this.unregisterContainerAdded = undefined;

    this.unregisterContainerUpdated?.();
    this.unregisterContainerUpdated = undefined;

    this.unregisterUpdateOperationChanged?.();
    this.unregisterUpdateOperationChanged = undefined;
  }

  handleContainerEvent(container) {
    void this.publishContainerState(container);
  }

  /**
   * The one path that decides whether this trigger covers a container and, if so,
   * publishes its retained state. The container events and the startup resync both go
   * through it, so the filters, topic and payload cannot drift apart.
   */
  private publishContainerState(container): Promise<void> {
    if (!this.mustTrigger(container)) {
      return Promise.resolve();
    }
    return this.trigger(container).then(
      () => undefined,
      (error) => {
        this.log.warn(`Error (${error.message})`);
        this.log.debug(error);
      },
    );
  }

  /**
   * Publish the current retained state of every stored container the trigger covers.
   * Discovery is republished at startup, but state only went out on container events,
   * so a container that never changes kept an empty retained topic (and an `unknown`
   * Home Assistant entity) after an upgrade moved the state topic (#1945). Also runs
   * after a reconnect, to send what trigger() refused while offline.
   */
  private async resyncContainerStates(): Promise<void> {
    let containers: Container[];
    try {
      containers = containerStore.getContainers({}) as Container[];
    } catch (error: unknown) {
      this.log.warn(`Failed to load containers for MQTT state resync (${getErrorMessage(error)})`);
      return;
    }
    await Promise.all(
      containers.map(async (container) => {
        try {
          await this.publishContainerState(container);
        } catch (error: unknown) {
          this.log.warn(
            `Failed to publish state for container [${container.name}] during MQTT state resync (${getErrorMessage(error)})`,
          );
        }
      }),
    );
  }

  /**
   * Republish a container's state payload when its update operation changes phase, so
   * the Home Assistant `update` entity's progress bar advances during an install and
   * clears itself the moment the operation reaches a terminal state (#210). Without
   * this the entity only refreshes on the watcher's next scan, which is why pressing
   * Install used to show nothing at all until the update was already over.
   *
   * The operation's own status and phase are deliberately not read from the event.
   * `trigger()` re-derives progress from the operation store on every publish, so this
   * handler only has to say "this container changed, publish it again" — one code path
   * produces the payload whichever event brought us here.
   */
  handleUpdateOperationChangedEvent(payload: UpdateOperationChangedEventPayload) {
    const container = this.resolveUpdateOperationContainer(payload);
    if (!container) {
      this.log.debug(
        `No stored container for update operation ${payload.operationId} (${payload.containerName}); skipping progress publish`,
      );
      return;
    }
    this.handleContainerEvent(container);
  }

  /**
   * Resolve the event back to the container row the state topic is built from.
   *
   * `newContainerId` comes first: once a local-Docker recreate has created the
   * replacement, the original id no longer exists in the store, and the terminal event
   * for a successful update is exactly the one that must land. A miss here costs a
   * delayed clear, not a stuck one — the watcher's next scan republishes the container
   * and `trigger()` recomputes progress from the store.
   */
  private resolveUpdateOperationContainer(payload: UpdateOperationChangedEventPayload) {
    try {
      for (const containerId of [payload.newContainerId, payload.containerId]) {
        if (typeof containerId === 'string' && containerId !== '') {
          const storedContainer = containerStore.getContainer(containerId);
          if (storedContainer) {
            return storedContainer;
          }
        }
      }
      return undefined;
    } catch (error: unknown) {
      this.log.warn(
        `Failed to resolve container for update operation ${payload.operationId} (${getErrorMessage(error)})`,
      );
      return undefined;
    }
  }

  /**
   * The Home Assistant `update` object for a container, or undefined when this trigger
   * is not driving a Home Assistant entity. Gated on `hass.enabled` rather than
   * `hass.discovery` so a hand-configured HA entity (the documented
   * `HASS_ENABLED=true, HASS_DISCOVERY=false` setup) still gets progress, while a
   * plain MQTT consumer's payload keeps exactly the shape it has today.
   */
  private getHassUpdateState(container): Record<string, unknown> | undefined {
    if (!this.configuration.hass?.enabled) {
      return undefined;
    }
    return buildHassUpdateState({
      installedVersion: container?.image?.tag?.value,
      progress: getHassUpdateProgress(this.getActiveUpdateOperation(container)),
    });
  }

  private getActiveUpdateOperation(container) {
    const containerId = typeof container?.id === 'string' ? container.id : '';
    if (containerId === '') {
      return undefined;
    }
    try {
      return updateOperationStore.getActiveOperationByContainerId(containerId);
    } catch (error: unknown) {
      // A store read that fails must not cost the state publish itself; the entity
      // falls back to "no update running", which the next publish corrects.
      this.log.warn(
        `Failed to read active update operation for container [${container.name}] (${getErrorMessage(error)})`,
      );
      return undefined;
    }
  }

  /**
   * Get the Trigger configuration schema.
   * @returns {*}
   */
  getConfigurationSchema() {
    return this.joi.object().keys({
      url: this.joi
        .string()
        .uri({
          scheme: ['mqtt', 'mqtts', 'tcp', 'tls', 'ws', 'wss'],
        })
        .required(),
      topic: this.joi.string().default(containerDefaultTopic),
      clientid: this.joi.string().default(() => generateClientId()),
      user: this.joi.string(),
      password: this.joi.string(),
      exclude: this.joi.string().allow('').default(''),
      agenttopicsegment: this.joi.boolean().default(false),
      hass: this.joi
        .object({
          enabled: this.joi.boolean().default(false),
          prefix: this.joi.string().default(hassDefaultPrefix),
          discovery: this.joi.boolean().default((parent) => !!parent?.enabled),
          agenttopicsegment: this.joi.boolean().default(hassAgentTopicSegmentDefault),
          commands: this.joi.boolean().default(false),
          buttons: this.joi.boolean().default(false),
          devicepercontainer: this.joi.boolean().default(hassDevicePerContainerDefault),
          attributes: this.joi
            .string()
            .valid(...HASS_ATTRIBUTE_PRESET_VALUES)
            .default('short'),
          filter: this.joi
            .object({
              include: this.joi.string().allow('').default(''),
              exclude: this.joi.string().allow('').default(''),
            })
            .default({
              include: '',
              exclude: '',
            }),
        })
        .default({
          enabled: false,
          prefix: hassDefaultPrefix,
          discovery: false,
          agenttopicsegment: hassAgentTopicSegmentDefault,
          commands: false,
          buttons: false,
          devicepercontainer: hassDevicePerContainerDefault,
          attributes: 'short',
          filter: {
            include: '',
            exclude: '',
          },
        }),
      tls: this.joi
        .object({
          clientkey: this.joi.string(),
          clientcert: this.joi.string(),
          cachain: this.joi.string(),
          rejectunauthorized: this.joi.boolean().default(true),
        })
        .default({
          clientkey: undefined,
          clientcert: undefined,
          cachain: undefined,
          rejectunauthorized: true,
        }),
    });
  }

  /**
   * Validate the configuration, then reconcile the plain-topic and Home
   * Assistant agent-segment flags. The state payload has to land on the
   * exact topic the Home Assistant discovery config names as `state_topic`
   * (#386, DR-129), and `Hass.ts` reads `hass.agenttopicsegment` directly,
   * so when the top-level `agenttopicsegment` opt-in is on it forces
   * `hass.agenttopicsegment` on too. The two flags must never disagree.
   */
  validateConfiguration(configuration: MqttConfiguration): MqttConfiguration {
    const validatedConfiguration = super.validateConfiguration(configuration);
    if (validatedConfiguration.agenttopicsegment) {
      validatedConfiguration.hass.agenttopicsegment = true;
    }
    return validatedConfiguration;
  }

  /**
   * Sanitize sensitive data
   * @returns {*}
   */
  maskConfiguration() {
    return this.maskFields(['password']);
  }

  async initTrigger() {
    this.clearContainerEventSubscriptions();
    await this.hass?.deregister();
    this.hass = undefined;
    const endingClient = this.endClient();
    if (endingClient) {
      await endingClient;
    }

    // Enforce simple mode
    this.configuration.mode = 'simple';

    const options: IClientOptions = {
      clientId: this.configuration.clientid,
    };
    if (this.configuration.user) {
      options.username = this.configuration.user;
    }
    if (this.configuration.password) {
      options.password = this.configuration.password;
    }
    if (this.configuration.tls.clientkey) {
      options.key = await fs.readFile(
        resolveConfiguredPath(this.configuration.tls.clientkey, {
          label: 'MQTT client key path',
        }),
      );
    }
    if (this.configuration.tls.clientcert) {
      options.cert = await fs.readFile(
        resolveConfiguredPath(this.configuration.tls.clientcert, {
          label: 'MQTT client certificate path',
        }),
      );
    }
    if (this.configuration.tls.cachain) {
      options.ca = [
        await fs.readFile(
          resolveConfiguredPath(this.configuration.tls.cachain, {
            label: 'MQTT CA chain path',
          }),
        ),
      ];
    }
    options.rejectUnauthorized = this.configuration.tls.rejectunauthorized;
    if (this.configuration.hass.enabled) {
      // Last Will: the broker flips every Home Assistant entity to unavailable
      // when this client drops without a clean disconnect.
      options.will = {
        topic: getAvailabilityTopic(this.configuration.topic),
        payload: Buffer.from(HASS_AVAILABILITY_OFFLINE),
        qos: 1,
        retain: true,
      };
    }

    this.client = await mqtt.connectAsync(this.configuration.url, options);

    if (this.configuration.hass.enabled) {
      // Birth message: connectAsync resolved on the first connect, so publish it
      // here. The connect listener below sends it again on later (re)connects.
      void this.publishBirth();
    }
    // Only later (re)connects reach this listener. The birth message is needed
    // again because the Will fired, and container state because trigger() refuses
    // to publish while offline. mqtt.js resubscribes the command topics itself.
    this.connectListener = () => {
      if (this.configuration.hass.enabled) {
        void this.publishBirth();
      }
      void this.resyncContainerStates();
    };
    this.client.on?.('connect', this.connectListener);
    if (this.configuration.hass.enabled) {
      this.hass = new Hass({
        client: this.client,
        configuration: this.configuration,
        log: this.log,
        isContainerAllowed: (container) => this.mustTrigger(container),
      });
      await this.hass.initCommandSubscription(); // #210
      await this.hass.resyncDiscovery();
      await this.resyncContainerStates();
    }
    this.unregisterContainerAdded = registerContainerAdded((container) =>
      this.handleContainerEvent(container),
    );
    this.unregisterContainerUpdated = registerContainerUpdated((container) =>
      this.handleContainerEvent(container),
    );
    if (this.configuration.hass.enabled) {
      this.unregisterUpdateOperationChanged = registerUpdateOperationChanged((payload) =>
        this.handleUpdateOperationChangedEvent(payload),
      );
    }
  }

  private async publishBirth(): Promise<void> {
    try {
      await this.client.publishAsync(
        getAvailabilityTopic(this.configuration.topic),
        HASS_AVAILABILITY_ONLINE,
        { retain: true, qos: 1 },
      );
    } catch (error: unknown) {
      this.log.warn(`Failed to publish MQTT birth message (${getErrorMessage(error)})`);
    }
  }

  async deregisterComponent(): Promise<void> {
    this.clearContainerEventSubscriptions();
    await this.hass?.deregister();
    this.hass = undefined;
    const endingClient = this.endClient();
    if (endingClient) {
      await endingClient;
    }
    await super.deregisterComponent();
  }

  /**
   * Whether container state topics carry the `agent/<name>` segment. On when
   * the plain top-level `agenttopicsegment` opt-in is set (scopes plain MQTT
   * topics per agent so two agents sharing a watcher name don't overwrite
   * each other's topic), or when the Home Assistant integration is on and its
   * own `hass.agenttopicsegment` is set (the segment then exists to keep the
   * state topic in step with the Home Assistant discovery/command topics
   * `Hass` builds, and `Hass` is only constructed when `hass.enabled` is
   * true). `validateConfiguration` forces `hass.agenttopicsegment` on
   * whenever the top-level flag is on, so the two conditions never disagree
   * once configuration has passed validation.
   */
  private isAgentTopicSegmentEnabled(): boolean {
    return (
      this.configuration.agenttopicsegment === true ||
      (this.configuration.hass?.enabled === true && !!this.configuration.hass.agenttopicsegment)
    );
  }

  getFilterConfig(): MqttFilterConfig {
    const includePaths = splitFilterPaths(this.configuration.hass?.filter?.include);
    if (includePaths.length > 0) {
      return {
        mode: 'include',
        stage: 'flattened',
        paths: includePaths,
      };
    }

    const hassExcludePaths = splitFilterPaths(this.configuration.hass?.filter?.exclude);
    if (hassExcludePaths.length > 0) {
      return {
        mode: 'exclude',
        stage: 'flattened',
        paths: hassExcludePaths,
      };
    }

    const legacyExcludePaths = splitFilterPaths(this.configuration.exclude);
    if (legacyExcludePaths.length > 0) {
      return {
        mode: 'exclude',
        stage: 'container',
        paths: legacyExcludePaths,
      };
    }

    return {
      mode: 'exclude',
      stage: 'container',
      paths: HASS_ATTRIBUTE_PRESETS[this.configuration.hass?.attributes ?? 'short'],
    };
  }

  private getStateTopic(container): string {
    return getContainerStateTopic({
      baseTopic: this.configuration.topic,
      container,
      // #386 — the state payload has to land on the exact topic the Home
      // Assistant discovery config names as `state_topic`, and `Hass` is only
      // ever constructed when `hass.enabled` is on. Keeping the segment tied
      // to `hass.enabled` here means the two are identical whenever a `Hass`
      // exists. Plain (non-Home-Assistant) MQTT subscribers keep the
      // unscoped topic they have always had, unless the top-level
      // `agenttopicsegment` opt-in is on (DR-130).
      agentTopicSegment: this.isAgentTopicSegmentEnabled(),
    });
  }

  /**
   * Publish a state message and wait for the broker to acknowledge it (QoS 1; a
   * QoS 0 publish resolves before the socket write can fail). mqtt.js waits out a
   * dropped connection, so bound the wait.
   */
  private async publishState(topic: string, payload: string, retain: boolean): Promise<void> {
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.client.publishAsync(topic, payload, { qos: 1, retain }),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(
            () => reject(new Error(`MQTT publish timed out after ${MQTT_PUBLISH_TIMEOUT_MS}ms`)),
            MQTT_PUBLISH_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Send an MQTT message with new image version details.
   *
   * @param container the container
   * @returns {Promise}
   */
  async trigger(container) {
    await this.publishContainer(container, true);
  }

  /**
   * The outbox holds the container as it was when the publish failed. The state
   * topic is retained, so send what the store holds now instead of replacing newer
   * state. A container that is gone is still announced, but not retained.
   */
  async dispatchOutboxEntry(entry: NotificationOutboxEntry): Promise<void> {
    const snapshot = (entry.payload as { container?: Container }).container;
    if (!snapshot) {
      return super.dispatchOutboxEntry(entry);
    }
    const stored = containerStore.getContainers({}) as Container[];
    const topic = this.getStateTopic(snapshot);
    const current =
      stored.find((container) => container.id === snapshot.id) ??
      stored.find((container) => this.getStateTopic(container) === topic);
    if (!current) {
      return this.publishContainer(snapshot, false);
    }
    const event = getNotificationEvent(snapshot);
    const container =
      event?.kind === 'container-resource-threshold'
        ? { ...current, notificationEvent: event }
        : current;
    return super.dispatchOutboxEntry({ ...entry, payload: { container } });
  }

  private async publishContainer(container, retain: boolean): Promise<void> {
    const containerTopic = this.getStateTopic(container);

    const filterConfig = this.getFilterConfig();
    const containerToPublish =
      filterConfig.stage === 'container'
        ? filterContainer(container, filterConfig.paths)
        : container;
    const flattenedContainer = flatten(containerToPublish);
    const containerToPublishFlattened =
      filterConfig.stage === 'flattened'
        ? filterConfig.mode === 'include'
          ? filterContainerInclude(flattenedContainer, filterConfig.paths)
          : filterContainer(flattenedContainer, filterConfig.paths)
        : flattenedContainer;

    // Additive: the Home Assistant `update` object is appended AFTER filtering, so an
    // aggressive include/exclude filter cannot strip the one key the entity's
    // value_template reads (#210).
    const hassUpdateState = this.getHassUpdateState(container);
    const containerToPublishWithState = hassUpdateState
      ? { ...containerToPublishFlattened, [HASS_UPDATE_STATE_KEY]: hassUpdateState }
      : containerToPublishFlattened;

    // Refuse instead of letting mqtt.js queue in memory: the caller records a
    // resolved trigger as sent, and a restart would drop the queued message.
    if (this.client.connected === false) {
      throw new Error('MQTT broker is not connected');
    }
    this.log.debug(`Publish container result to ${containerTopic}`);
    await this.publishState(containerTopic, JSON.stringify(containerToPublishWithState), retain);
  }

  /**
   * Mqtt trigger does not support batch mode.
   * @returns {Promise<void>}
   */

  async triggerBatch() {
    throw new Error('This trigger does not support "batch" mode');
  }
}

export default Mqtt;
