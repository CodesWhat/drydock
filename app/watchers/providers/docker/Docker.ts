import type Dockerode from 'dockerode';
import Joi from 'joi';
import joiCron from '../../../util/joi-cron.js';

const joi = joiCron(Joi);

import cron, { type ScheduledTask } from 'node-cron';
import * as event from '../../../event/index.js';
import log from '../../../log/index.js';
import { type Container, type ContainerReport, fullName } from '../../../model/container.js';
import {
  DEFAULT_MAINTENANCE_WINDOW_SCOPE,
  MAINTENANCE_WINDOW_SCOPES,
  type MaintenanceWindowScope,
} from '../../../model/watcher-maintenance-window.js';
import {
  getLoggerInitFailureCounter,
  getWatchContainerGauge,
} from '../../../prometheus/watcher.js';
import { runWithRegistryMirrors } from '../../../registries/registry-mirrors.js';
import type { ComponentConfiguration } from '../../../registry/Component.js';
import * as registry from '../../../registry/index.js';
import { isObservationMode } from '../../../runtime/observation-mode.js';
import { failClosedAuth } from '../../../security/auth.js';
import * as storeContainer from '../../../store/container.js';
import debounce from '../../../util/debounce.js';
import { getErrorMessage } from '../../../util/error.js';
import parse from '../../../util/parse-image-name.js';
import { sleep } from '../../../util/sleep.js';
import { type HelperDockerApi, reapVolumeBrowserHelpers } from '../../../volumes/helper.js';
import {
  forgetControllerLocalEnumeration,
  recordControllerLocalEnumeration,
  seedControllerLocalEnumeration,
} from '../../controller-local-container-ids.js';
import { consumeFreshContainerScheduledPollSkip } from '../../registry-webhook-fresh.js';
import Watcher from '../../Watcher.js';
import { markScanIncomplete, markScanPartial, setRetainedContainers } from '../../watch-outcome.js';
import { updateContainerFromInspect as updateContainerFromInspectState } from './container-event-update.js';
import {
  buildContainerWatchFilter,
  type ContainerWatchFilterConfiguration,
  getContainerFilterConfigurationSchema,
  shouldWatchContainer,
} from './container-filter.js';
import {
  type AliasFilterDecision,
  applyEffectiveDockerConfigFromLabels,
  filterRecreatedContainerAliases,
  getDockerWatcherRegistryId,
  getDockerWatcherSourceKey,
  getLabel,
  getMatchingImgsetConfiguration as getMatchingImgsetConfigurationState,
  getPendingDiscoverySettleDelayMs,
  getSettledContainersToWatch,
  getSettledPendingDiscoveryIds,
  isDockerWatcher,
  pruneOldContainers,
  resolveEffectiveContainerTagPolicy,
  resolveTriggerLabelOverrides,
} from './container-init.js';
import {
  type DockerContainerWatchOptions,
  mapContainerToContainerReport as mapContainerToContainerReportState,
} from './container-processing.js';
import {
  type ContainerStateAlertTracker,
  createContainerStateAlertTracker,
  getRestartLoopConfigurationSchema,
  type RestartLoopConfiguration,
} from './container-state-alerts.js';
import { warnIfCurlHealthcheckOverride } from './curl-healthcheck-warning.js';
import {
  endDigestCachePollCycleForRegistries,
  startDigestCachePollCycleForRegistries,
} from './digest-cache-lifecycle.js';
import { watchDockerContainer } from './docker-container-watch.js';
import {
  type CronWatchDeadlineHandle,
  type CronWatchOptions,
  type CronWatchOrchestrationWatcher,
  resetCronWatchState,
  watchFromCronOrchestration,
} from './docker-cron-watch.js';
import {
  invalidateDockerEventStreamOrchestration,
  listenDockerEventsOrchestration,
  onDockerEventOrchestration,
  processDockerEventOrchestration,
  processDockerEventPayloadOrchestration,
} from './docker-event-orchestration.js';
import {
  cleanupDockerEventsStream as cleanupDockerEventsStreamState,
  DOCKER_EVENTS_RECONNECT_BASE_DELAY_MS,
  isRecoverableDockerEventParseError as isRecoverableDockerEventParseErrorHelper,
  onDockerEventsStreamFailure as onDockerEventsStreamFailureHelper,
  resetDockerEventsReconnectBackoff as resetDockerEventsReconnectBackoffState,
  scheduleDockerEventsReconnect as scheduleDockerEventsReconnectState,
} from './docker-events.js';
import {
  buildFallbackContainerReport,
  getContainerDisplayName,
  getContainerName,
  getFirstConfigNumber,
  getFirstConfigString,
  getImageForRegistryLookup,
  getImageReferenceCandidatesFromPattern,
  getImgsetSpecificity,
  getInspectValueByPath,
  getOldContainers,
  getSemverTagFromInspectPath,
  getStillInWatchScopeContainerIds,
  normalizeConfigNumberValue,
  shouldUpdateDisplayNameFromContainerName,
} from './docker-helpers.js';
import {
  appendBoundedHistoryEntry,
  filterAndSliceTimestampedHistory,
  RECENT_ALIAS_FILTER_DECISION_LIMIT,
  RECENT_DOCKER_EVENT_LIMIT,
} from './docker-history.js';
import {
  addImageDetailsToContainerOrchestration,
  type ContainerLabelOverrides,
  createDockerImageDetailsHelpers,
} from './docker-image-details-orchestration.js';
import { createDockerInventoryRefresh, type DockerInventoryWatcher } from './docker-inventory.js';
import { type DockerRecentEvent, toRecentDockerEvent } from './docker-recent-event.js';
import { DaemonRegistryMirrors } from './docker-registry-mirrors.js';
import {
  applyRemoteAuthHeadersForWatcher,
  ensureRemoteAuthHeadersForWatcher,
  initWatcherWithRemoteAuth,
} from './docker-remote-auth.js';
import { createStderrFallbackLogger, serializeFallbackLogValue } from './fallback-logger.js';
import {
  type ContainerWatchLogger,
  type FindNewVersionOptions,
  findNewVersion as findNewVersionState,
  normalizeContainer,
  probeManifestDigest,
} from './image-comparison.js';
import { getOperatorAccessLabels } from './image-label-provenance.js';
import {
  ddDisplayIcon,
  ddDisplayName,
  ddLinkTemplate,
  ddPortLabel,
  ddRegistryLookupImage,
  ddRegistryLookupUrl,
  ddTagCeiling,
  ddTagExclude,
  ddTagFamily,
  ddTagInclude,
  ddTagPinInfo,
  ddTagStops,
  ddTagTransform,
  ddWatch,
} from './label.js';
import {
  getNextMaintenanceWindow,
  hasNarrowMinuteField,
  isInMaintenanceWindow,
  isScanGatedByMaintenanceWindow,
} from './maintenance.js';
import {
  createMutableOidcState,
  getOidcGrantType,
  getRemoteAuthResolution as getRemoteAuthResolutionState,
  isRemoteOidcTokenRefreshRequired,
  OIDC_DEVICE_URL_PATHS,
  OIDC_GRANT_TYPE_PATHS,
} from './oidc.js';
import { detectPodmanCompatibility } from './podman-detection.js';
import { warnIfSocketNotProxied } from './socket-proxy-warning.js';
import { restoreStoredServiceLabels, SWARM_SERVICE_ID_LABEL } from './swarm-service-labels.js';
import { filterBySegmentCount, getCurrentPrefix, getFirstDigitIndex } from './tag-candidates.js';
import { getDockerMaturityConfigurationSchema, withStoredSkipTags } from './update-policy.js';
import {
  allSettledWithDockerWatchConcurrency,
  mapWithDockerWatchConcurrency,
} from './watch-concurrency.js';

export interface DockerWatcherConfiguration
  extends ComponentConfiguration,
    ContainerWatchFilterConfiguration {
  socket: string;
  host?: string;
  protocol?: 'http' | 'https' | 'ssh';
  sshuser?: string;
  sshpassword?: string;
  sshkeyfile?: string;
  sshpassphrase?: string;
  sshagent?: string;
  sshhostkey?: string;
  port: number;
  restartloop?: RestartLoopConfiguration;
  auth?: {
    type?: 'basic' | 'bearer' | 'oidc';
    user?: string;
    password?: string;
    bearer?: string;
    insecure?: boolean;
    oidc?: Record<string, unknown>;
  };
  cafile?: string;
  certfile?: string;
  keyfile?: string;
  cron: string;
  jitter: number;
  watchbydefault: boolean;
  watchall: boolean;
  watchevents: boolean;
  registrymirrors: boolean;
  composedependencies: boolean;
  maintenancewindow?: string;
  maintenancewindowtz: string;
  maintenancewindowscope: MaintenanceWindowScope;
  maturitymode?: 'all' | 'mature';
  maturityminagedays?: number;
  maturityskipreleases?: number;
  maturityreleasefallbackdays?: number;
  imgset?: Record<string, Record<string, unknown>>;
  tag?: {
    family?: 'strict' | 'loose';
    pin?: {
      info?: boolean;
    };
  };
}

const START_WATCHER_DELAY_MS = 1000;

const DEBOUNCED_WATCH_CRON_MS = 5000;
const DOCKER_EVENTS_BUFFER_MAX_BYTES = 1024 * 1024;
const MAINTENANCE_WINDOW_QUEUE_POLL_MS = 60 * 1000;
interface DockerEventsStream {
  on: (eventName: string, handler: (...args: unknown[]) => unknown) => unknown;
  removeAllListeners?: (eventName?: string) => unknown;
  destroy?: () => void;
}

interface CronTaskWithNextMatch {
  destroy: () => void;
  timeMatcher: {
    getNextMatch: (fromDate: Date) => unknown;
  };
}

interface DockerApiWithMutableModemHeaders {
  modem?: {
    headers?: Record<string, string>;
  };
}

interface DockerContainerSummaryLike {
  Id: string;
  Image: string;
  Labels?: Record<string, string>;
  Names?: string[];
  State?: string;
  Ports?: unknown;
  Mounts?: unknown;
  [key: string]: unknown;
}

interface DockerContainerSummaryWithLabels extends DockerContainerSummaryLike {
  Labels: Record<string, string>;
}

interface DockerImageInspectPayloadLike {
  RepoTags?: string[];
  RepoDigests?: string[];
  [key: string]: unknown;
}

interface ParsedImageReferenceLike {
  tag?: string;
  [key: string]: unknown;
}

type DockerRemoteAuthWatcher = Parameters<typeof initWatcherWithRemoteAuth>[0];
type DockerRemoteAuthResolutionInput = Parameters<typeof getRemoteAuthResolutionState>[0];
type DockerEventsWatcher = Parameters<typeof listenDockerEventsOrchestration>[0];
type DockerEventsReconnectError = Parameters<typeof scheduleDockerEventsReconnectState>[3];
type DockerEventsFailureStream = Parameters<typeof onDockerEventsStreamFailureHelper>[2];
type DockerEventsFailureError = Parameters<typeof onDockerEventsStreamFailureHelper>[4];
type DockerEventParseErrorInput = Parameters<typeof isRecoverableDockerEventParseErrorHelper>[0];
type DockerContainerInspectPayload = Parameters<typeof updateContainerFromInspectState>[1];
type DockerImageDetailsWatcher = Parameters<typeof addImageDetailsToContainerOrchestration>[0];
type DockerImageDetailsContainer = Parameters<typeof addImageDetailsToContainerOrchestration>[1];

type DockerWatcherSourceProbe = {
  name: string;
  agent?: string;
  configuration: Pick<DockerWatcherConfiguration, 'host' | 'socket' | 'protocol' | 'port'>;
};

function normalizeAgentValue(agent: unknown): string | undefined {
  if (typeof agent !== 'string') {
    return undefined;
  }
  return agent === '' ? undefined : agent;
}

function getContainersFromSameDockerSource(
  currentWatcher: DockerWatcherSourceProbe,
  containersInStore: Container[],
) {
  const currentWatcherSourceKey = getDockerWatcherSourceKey(currentWatcher);
  const currentWatcherAgent = normalizeAgentValue(currentWatcher.agent);
  const watcherRegistryState = registry.getState().watcher;

  return containersInStore.filter((storedContainer) => {
    if (normalizeAgentValue(storedContainer.agent) !== currentWatcherAgent) {
      return false;
    }

    if (storedContainer.watcher === currentWatcher.name) {
      return true;
    }

    const staleWatcherId = getDockerWatcherRegistryId(
      storedContainer.watcher,
      normalizeAgentValue(storedContainer.agent),
    );
    if (staleWatcherId === '') {
      return false;
    }
    const staleWatcher = watcherRegistryState[staleWatcherId];
    if (!isDockerWatcher(staleWatcher)) {
      return false;
    }

    return getDockerWatcherSourceKey(staleWatcher) === currentWatcherSourceKey;
  });
}

/**
 * Docker Watcher Component.
 */
class Docker extends Watcher<DockerWatcherConfiguration> {
  public configuration: DockerWatcherConfiguration = {} as DockerWatcherConfiguration;
  declare public dockerApi: Dockerode;
  public watchCron?: ScheduledTask;
  public watchCronTimeout?: ReturnType<typeof setTimeout>;
  public watchCronDebounced?: (reason?: string) => void;
  public listenDockerEventsTimeout?: ReturnType<typeof setTimeout>;
  public dockerEventsReconnectTimeout?: ReturnType<typeof setTimeout>;
  public dockerEventsReconnectDelayMs: number = DOCKER_EVENTS_RECONNECT_BASE_DELAY_MS;
  public dockerEventsReconnectAttempt: number = 0;
  public dockerEventsStream?: DockerEventsStream;
  public isDockerEventsListenerActive: boolean = false;
  public maintenanceWindowQueueTimeout?: ReturnType<typeof setTimeout>;
  public maintenanceWindowWatchQueued: boolean = false;
  public dockerEventsBuffer = '';
  public remoteOidcAccessToken?: string;
  public remoteOidcRefreshToken?: string;
  public remoteOidcAccessTokenExpiresAt?: number;
  public remoteOidcDeviceCodeCompleted?: boolean;
  public remoteAuthBlockedReason?: string;
  public isWatcherDeregistered: boolean = false;
  public isCronWatchInProgress: boolean = false;
  // True when the last watch() could not enumerate every container (the list
  // call failed, or some containers could not be inspected). The one-shot
  // `scan` command reads it, because watch() itself only logs these.
  public lastScanIncomplete: boolean = false;
  private readonly daemonRegistryMirrors = new DaemonRegistryMirrors({
    isEnabled: () => this.configuration.registrymirrors !== false,
    readInfo: () => this.dockerApi.info(),
    getLog: () => this.log,
  });
  // Bumped on every getContainers() call before its first await, so a
  // stale call's listContainers() result can tell it no longer owns the
  // right to record the claim set (see recordControllerLocalEnumeration()
  // guard in getContainers()).
  private controllerLocalEnumerationGeneration: number = 0;
  // Bumped ONLY in deregisterComponent() (never by watch() itself), so any
  // number of concurrent watch()/getContainers() calls on this instance -
  // a cron scan, an AgentWatcher's direct delegate.watch() call, a manual
  // single-container scan - can each capture the same value at their own
  // start without colliding with one another, and all of them go stale
  // together the moment the watcher is actually torn down (DR-72 review
  // finding #3: a self-minting counter here made an overlapping delegate
  // watch() permanently wedge isCronWatchInProgress true, since nothing
  // else ever clears it). Checked before emitting reports, writing the
  // snapshot, updating lastRunAt, and pruning in getContainers(); threaded
  // into watchContainer() so a per-container store write mid-scan is gated
  // the same way (see container-processing.ts's isScanStale).
  private scanGeneration: number = 0;
  // Minted fresh by every runCronWatch() call in docker-cron-watch.ts
  // (never reset elsewhere), so that function's own isCronWatchInProgress
  // reset can tell whether it is still the outstanding cron run - a
  // deliberately separate concern from scanGeneration above, which only
  // tracks deregistration and would otherwise let an unrelated concurrent
  // watch() call (see scanGeneration's comment) leave the flag stuck true
  // forever with nothing left to clear it.
  public cronRunGeneration: number = 0;
  // Single-flight state for watchFromCron; see watchFromCronOrchestration()
  // in docker-cron-watch.ts for the coalescing contract.
  public cronWatchInFlight?: Promise<ContainerReport[]>;
  public cronWatchRescanRequested: boolean = false;
  public cronWatchRescanReason?: string;
  public cronWatchRescanIgnoreMaintenanceWindow: boolean = false;
  // A discovery-settle check parked behind a running scan (watchFromCronOrchestration()).
  public cronWatchPendingDiscoveryRequested: boolean = false;
  public cronWatchDeadlineHandle?: CronWatchDeadlineHandle;
  private containerStateAlertTracker?: ContainerStateAlertTracker;
  public recentDockerEvents: DockerRecentEvent[] = [];
  public recentAliasFilterDecisions: AliasFilterDecision[] = [];
  public pendingDiscoveries: Map<string, { firstSeenAtMs: number; name: string }> = new Map();
  public pendingDiscoverySettleTimeout?: NodeJS.Timeout;
  public unregisterContainerUpdateApplied?: () => void;
  // Set at init() by detectPodmanCompatibility(); see podman-detection.ts.
  public isPodman?: boolean;
  public podmanVersion?: string;
  #cachedTimeMatcher: { cron: string; matcher: CronTaskWithNextMatch['timeMatcher'] } | undefined;

  ensureLogger() {
    if (!this.log) {
      try {
        this.log = log.child({
          component: `watcher.docker.${this.name || 'default'}`,
        });
      } catch (error) {
        const watcherName = this.name || 'default';
        const watcherType = this.type || 'docker';
        this.log = createStderrFallbackLogger({
          component: `watcher.docker.${watcherName}`,
          fallback: 'stderr-json',
        });

        getLoggerInitFailureCounter()?.labels({ type: watcherType, name: watcherName }).inc();

        this.log.error(
          {
            error: serializeFallbackLogValue(error),
          },
          'Failed to initialize watcher logger; using stderr fallback logger',
        );
      }
    }
  }

  getConfigurationSchema() {
    return joi.object().keys({
      socket: this.joi.string().default('/var/run/docker.sock'),
      proxywarning: this.joi.boolean().default(true),
      host: this.joi.string(),
      protocol: this.joi.string().valid('http', 'https', 'ssh'),
      port: this.joi
        .number()
        .port()
        .default((parent: { protocol?: string }) => (parent.protocol === 'ssh' ? 22 : 2375)),
      sshuser: this.joi.string().when('protocol', {
        is: 'ssh',
        then: this.joi.required(),
        otherwise: this.joi.forbidden(),
      }),
      sshhostkey: this.joi.string().when('protocol', {
        is: 'ssh',
        then: this.joi.required(),
        otherwise: this.joi.forbidden(),
      }),
      sshpassword: this.joi
        .string()
        .when('protocol', { is: 'ssh', otherwise: this.joi.forbidden() }),
      sshkeyfile: this.joi
        .string()
        .when('protocol', { is: 'ssh', otherwise: this.joi.forbidden() }),
      sshpassphrase: this.joi
        .string()
        .when('protocol', { is: 'ssh', otherwise: this.joi.forbidden() }),
      sshagent: this.joi.string().when('protocol', { is: 'ssh', otherwise: this.joi.forbidden() }),
      auth: this.joi
        .object({
          type: this.joi.string().valid('basic', 'bearer', 'oidc').insensitive(),
          user: this.joi.string(),
          password: this.joi.string(),
          bearer: this.joi.string(),
          insecure: this.joi.boolean().default(false),
          oidc: this.joi.object(),
        })
        .when('protocol', { is: 'ssh', then: this.joi.forbidden() }),
      cafile: this.joi.string().when('protocol', { is: 'ssh', then: this.joi.forbidden() }),
      certfile: this.joi.string().when('protocol', { is: 'ssh', then: this.joi.forbidden() }),
      keyfile: this.joi.string().when('protocol', { is: 'ssh', then: this.joi.forbidden() }),
      cron: joi.string().cron().default('0 */6 * * *'),
      jitter: this.joi.number().integer().min(0).default(60000),
      watchbydefault: this.joi.boolean().default(true),
      watchall: this.joi.boolean().default(false),
      ...getContainerFilterConfigurationSchema(this.joi),
      watchevents: this.joi.boolean().default(true),
      registrymirrors: this.joi.boolean().default(true),
      composedependencies: this.joi.boolean().default(true),
      maintenancewindow: joi.string().cron().optional(),
      maintenancewindowtz: this.joi.string().default('UTC'),
      maintenancewindowscope: this.joi
        .string()
        .valid(...MAINTENANCE_WINDOW_SCOPES)
        .default(DEFAULT_MAINTENANCE_WINDOW_SCOPE),
      ...getDockerMaturityConfigurationSchema(this.joi),
      restartloop: getRestartLoopConfigurationSchema(this.joi),
      discoverysettlems: this.joi.number().integer().min(0).default(30_000), // sync w/ DEFAULT_DISCOVERY_SETTLE_MS
      tag: this.joi.object({
        family: this.joi.string().valid('strict', 'loose').default('strict'),
        ceiling: this.joi.string().valid('major', 'minor'),
        pin: this.joi.object({
          info: this.joi.boolean().default(true),
        }),
      }),
      imgset: this.joi
        .object()
        .pattern(
          this.joi.string(),
          this.joi.object({
            image: this.joi.string().required(),
            include: this.joi.string(),
            exclude: this.joi.string(),
            transform: this.joi.string(),
            tag: this.joi.object({
              include: this.joi.string(),
              exclude: this.joi.string(),
              transform: this.joi.string(),
              family: this.joi.string().valid('strict', 'loose'),
              ceiling: this.joi.string().valid('major', 'minor'),
              stops: this.joi.string(),
              pin: this.joi.object({
                info: this.joi.boolean(),
              }),
            }),
            link: this.joi.object({
              template: this.joi.string(),
            }),
            display: this.joi.object({
              name: this.joi.string(),
              icon: this.joi.string(),
            }),
            trigger: this.joi.object({
              include: this.joi.string(),
              exclude: this.joi.string(),
            }),
            registry: this.joi.object({
              lookup: this.joi.object({
                image: this.joi.string(),
                url: this.joi.string(),
              }),
            }),
            watch: this.joi.object({
              digest: this.joi.string().valid('true', 'false'),
            }),
            inspect: this.joi.object({
              tag: this.joi.object({
                path: this.joi.string(),
              }),
            }),
          }),
        )
        .default({}),
    });
  }

  maskConfiguration() {
    const hasMaintenanceWindow = !!this.configuration.maintenancewindow;
    const nextMaintenanceWindow = hasMaintenanceWindow
      ? this.getNextMaintenanceWindowDate()?.toISOString()
      : undefined;

    return {
      ...this.maskFields(['sshpassword', 'sshpassphrase']),
      maintenancewindowopen: hasMaintenanceWindow ? this.isMaintenanceWindowOpen() : undefined,
      maintenancewindowqueued: hasMaintenanceWindow ? this.maintenanceWindowWatchQueued : false,
      maintenancenextwindow: nextMaintenanceWindow,
      authblocked: this.remoteAuthBlockedReason !== undefined,
      authblockedreason: this.remoteAuthBlockedReason,
      auth: this.configuration.auth
        ? {
            type: this.configuration.auth.type,
            user: Docker.mask(this.configuration.auth.user),
            password: Docker.mask(this.configuration.auth.password),
            bearer: Docker.mask(this.configuration.auth.bearer),
            insecure: this.configuration.auth.insecure,
            oidc: this.configuration.auth.oidc
              ? {
                  ...this.configuration.auth.oidc,
                  clientsecret: Docker.mask(
                    getFirstConfigString(this.configuration.auth.oidc, ['clientsecret']),
                  ),
                  accesstoken: Docker.mask(
                    getFirstConfigString(this.configuration.auth.oidc, ['accesstoken']),
                  ),
                  refreshtoken: Docker.mask(
                    getFirstConfigString(this.configuration.auth.oidc, ['refreshtoken']),
                  ),
                }
              : undefined,
          }
        : undefined,
    };
  }

  isMaintenanceWindowOpen() {
    if (!this.configuration.maintenancewindow) {
      return true;
    }
    return isInMaintenanceWindow(
      this.configuration.maintenancewindow,
      this.configuration.maintenancewindowtz,
    );
  }

  getNextMaintenanceWindowDate(fromDate: Date = new Date()) {
    if (!this.configuration.maintenancewindow) {
      return undefined;
    }
    return getNextMaintenanceWindow(
      this.configuration.maintenancewindow,
      this.configuration.maintenancewindowtz,
      fromDate,
    );
  }

  getNextScheduledRunDate(fromDate: Date = new Date()) {
    if (!this.configuration.cron) {
      return undefined;
    }

    try {
      if (this.#cachedTimeMatcher?.cron !== this.configuration.cron) {
        const task = cron.createTask(
          this.configuration.cron,
          () => {},
        ) as unknown as CronTaskWithNextMatch;
        task.destroy();
        this.#cachedTimeMatcher = { cron: this.configuration.cron, matcher: task.timeMatcher };
      }
      const nextMatch = this.#cachedTimeMatcher.matcher.getNextMatch(fromDate);
      return nextMatch instanceof Date ? nextMatch : undefined;
    } catch {
      this.#cachedTimeMatcher = undefined;
      return undefined;
    }
  }

  override getNextRunAt(): string | undefined {
    const now = new Date();

    // Under the install scope the scan is never held back by the window, so the next run is
    // just the next cron match; reporting the next window would say the watcher is asleep
    // until 2am when it is in fact scanning on schedule.
    if (!isScanGatedByMaintenanceWindow(this.configuration)) {
      return this.getNextScheduledRunDate(now)?.toISOString();
    }

    if (this.maintenanceWindowWatchQueued) {
      return this.getNextMaintenanceWindowDate(now)?.toISOString();
    }

    const nextScheduledRun = this.getNextScheduledRunDate(now);
    if (!nextScheduledRun) {
      return undefined;
    }

    if (
      isInMaintenanceWindow(
        this.configuration.maintenancewindow,
        this.configuration.maintenancewindowtz,
        nextScheduledRun,
      )
    ) {
      return nextScheduledRun.toISOString();
    }

    return this.getNextMaintenanceWindowDate(nextScheduledRun)?.toISOString();
  }

  clearMaintenanceWindowQueue() {
    if (this.maintenanceWindowQueueTimeout) {
      clearTimeout(this.maintenanceWindowQueueTimeout);
      this.maintenanceWindowQueueTimeout = undefined;
    }
    this.maintenanceWindowWatchQueued = false;
  }

  /**
   * Tell a digest-mode action trigger that this watcher's window is open and the scan that
   * consumed the queued catch-up has finished, so it can flush the installs it deferred
   * instead of holding them until its next digest cron.
   *
   * A failure here is logged and swallowed: the scan itself has already done its work by
   * this point, and a trigger that cannot be told is no reason to report the scan as failed.
   */
  async announceMaintenanceWindowOpened(): Promise<void> {
    try {
      await event.emitMaintenanceWindowOpened({ watcherId: this.getId() });
    } catch (e: unknown) {
      this.ensureLogger();
      if (this.log && typeof this.log.warn === 'function') {
        this.log.warn(`Unable to announce the maintenance window opening (${getErrorMessage(e)})`);
      }
    }
  }

  queueMaintenanceWindowWatch() {
    this.maintenanceWindowWatchQueued = true;
    if (this.maintenanceWindowQueueTimeout) {
      return;
    }
    this.maintenanceWindowQueueTimeout = setTimeout(
      () => this.checkQueuedMaintenanceWindowWatch(),
      MAINTENANCE_WINDOW_QUEUE_POLL_MS,
    );
  }

  async checkQueuedMaintenanceWindowWatch() {
    this.maintenanceWindowQueueTimeout = undefined;
    if (!this.configuration.maintenancewindow || !this.maintenanceWindowWatchQueued) {
      this.clearMaintenanceWindowQueue();
      return;
    }

    if (!this.isMaintenanceWindowOpen()) {
      this.queueMaintenanceWindowWatch();
      return;
    }

    try {
      this.ensureLogger();
      if (this.log && typeof this.log.info === 'function') {
        this.log.info('Maintenance window opened - running queued update check');
      }
      // The scan itself announces the opening once it has run: it is the one that consumes
      // the armed queue, and an ordinary cron tick can reach the open window before this
      // poll does.
      await this.watchFromCron({
        ignoreMaintenanceWindow: true,
        reason: 'maintenance-window',
      });
    } catch (e: unknown) {
      this.ensureLogger();
      if (this.log && typeof this.log.warn === 'function') {
        this.log.warn(`Unable to run queued maintenance watch (${getErrorMessage(e)})`);
      }
    }
  }

  /**
   * Init the Watcher.
   */
  async init() {
    this.ensureLogger();
    this.isWatcherDeregistered = false;
    this.warnIfNarrowMaintenanceWindow();
    warnIfSocketNotProxied({ ...this.configuration, name: this.name }, this.log);
    await warnIfCurlHealthcheckOverride(this.log);
    await this.initWatcher();
    await detectPodmanCompatibility(this);
    // A remote watcher's OIDC bearer header is not set by initWatcher(); it
    // is refreshed lazily, the same way getContainers() refreshes it before
    // its own listContainers() call below. Skipping this would send the
    // seed's listContainers() out with no Authorization header on a remote
    // OIDC watcher, so it fails and the seed swallows the failure, silently
    // seeding nothing. A blocked-auth watcher (remoteAuthBlockedReason set)
    // throws here; catch it the same way getContainers() callers do, so a
    // watcher that registers in blocked mode still finishes init() rather
    // than failing registration outright.
    //
    // Exception: a watcher that still needs its first-time interactive OIDC
    // device authorization is left alone here. registerWatchers() awaits
    // every watcher's init() via Promise.all(), so awaiting a flow that
    // waits on a human to visit a URL and enter a code (up to
    // OIDC_DEVICE_POLL_TIMEOUT_MS) would stall the whole controller's
    // startup, not just this watcher. That watcher's first scheduled scan
    // still runs the flow, same as before this change; only the seed below
    // goes out unauthenticated this once.
    if (this.wouldRefreshRequireInteractiveOidcDeviceFlow()) {
      this.log.info(
        `Remote watcher ${this.name} needs first-time OIDC device authorization; deferring it to the first scheduled scan instead of blocking startup`,
      );
    } else {
      try {
        await this.ensureRemoteAuthHeaders();
      } catch (e: unknown) {
        this.log.warn(
          `Unable to refresh remote auth before seeding controller-local container ids (${getErrorMessage(e)})`,
        );
      }
    }
    await this.daemonRegistryMirrors.refresh();
    await seedControllerLocalEnumeration(this, this.dockerApi, this.log);
    // The one-shot `scan` command drives watch() itself and exits, so it gets
    // no cron, startup scan, docker events stream or update listener.
    if (isObservationMode()) {
      return;
    }
    // Best effort, never throws: clears volume browser helpers a dead process left behind.
    void reapVolumeBrowserHelpers(this.dockerApi as unknown as HelperDockerApi, this.log);
    this.log.info(`Cron scheduled (${this.configuration.cron})`);
    this.watchCron = cron.schedule(
      this.configuration.cron,
      () => this.watchFromCron({ reason: 'schedule' }),
      {
        maxRandomDelay: this.configuration.jitter,
      },
    );

    this.unregisterContainerUpdateApplied = event.registerContainerUpdateApplied(
      async (containerName) => {
        await this.maybeFastResyncAfterUpdate(containerName).catch(() => undefined);
      },
      { id: this.getId(), order: 0 },
    );

    // Watch at startup after all components have been registered.
    this.watchCronTimeout = setTimeout(
      () => this.watchFromCron({ reason: 'startup' }),
      START_WATCHER_DELAY_MS,
    );

    // listen to docker events
    if (this.configuration.watchevents) {
      this.isDockerEventsListenerActive = true;
      this.watchCronDebounced = debounce((reason: string = 'docker-event') => {
        // the debounce helper exposes no cancel, so deregisterComponent() cannot
        // clear a pending timeout and this fires up to DEBOUNCED_WATCH_CRON_MS
        // after teardown. watchFromCronOrchestration() refuses a deregistered
        // watcher too; stopping here keeps the dead scan off the call stack
        // entirely. The catch matches the discovery-settle fallback below: a
        // bare `void` would surface a failed scan as an unhandled rejection.
        if (this.isWatcherDeregistered) {
          return;
        }
        void this.watchFromCron({ reason }).catch(() => undefined);
      }, DEBOUNCED_WATCH_CRON_MS);
      this.listenDockerEventsTimeout = setTimeout(
        this.listenDockerEvents.bind(this),
        START_WATCHER_DELAY_MS,
      );
    } else {
      this.isDockerEventsListenerActive = false;
    }
  }

  async initWatcher() {
    await initWatcherWithRemoteAuth(this.asRemoteAuthWatcher());
  }

  /**
   * Warn once at init when the configured maintenance window has a fixed
   * minute field, since it only opens the window for that exact minute per
   * matching hour rather than the whole hour(s) (#639).
   */
  warnIfNarrowMaintenanceWindow() {
    const { maintenancewindow } = this.configuration;
    if (maintenancewindow && hasNarrowMinuteField(maintenancewindow)) {
      this.log.warn(
        `Maintenance window '${maintenancewindow}' has a fixed minute field, so the window ` +
          'is only open during those exact minutes (cron is matched per minute, not as a ' +
          "range). Use '*' in the minute field to keep the window open for the whole hour(s), " +
          "e.g. '* 2-3 * * *'.",
      );
    }
  }

  async recreateDockerClient() {
    await initWatcherWithRemoteAuth(this.asRemoteAuthWatcher());
  }

  isHttpsRemoteWatcher(options: Dockerode.DockerOptions) {
    if (options.protocol === 'https') {
      return true;
    }
    return Boolean(options.ca || options.cert || options.key);
  }

  getOidcAuthConfiguration() {
    return this.configuration.auth?.oidc || {};
  }

  getOidcAuthString(paths: string[]) {
    return getFirstConfigString(this.getOidcAuthConfiguration(), paths);
  }

  getOidcAuthNumber(paths: string[]) {
    return getFirstConfigNumber(this.getOidcAuthConfiguration(), paths);
  }

  /**
   * True when refreshing this watcher's remote auth right now would start
   * (or resume) an interactive OIDC device-code authorization rather than a
   * plain network round trip. `init()` uses this to decide whether it is
   * safe to await `ensureRemoteAuthHeaders()` before the controller-local
   * seed. A cached, still-valid token or a non-interactive grant
   * (client_credentials, refresh_token) returns false: those refresh in a
   * single HTTP round trip and are safe to await inline. Mirrors
   * `determineGrantType()`'s own device-flow eligibility check (grant type
   * resolves to device_code AND a device authorization URL is configured);
   * a device_code grant with no device URL falls back to client_credentials
   * there too, so it is not treated as interactive here either.
   */
  private wouldRefreshRequireInteractiveOidcDeviceFlow(): boolean {
    const auth = this.configuration.auth;
    if (!this.configuration.host || !auth) {
      return false;
    }
    const { authType } = this.getRemoteAuthResolution(auth);
    if (authType !== 'oidc') {
      return false;
    }
    if (!isRemoteOidcTokenRefreshRequired(this.getOidcStateAdapter())) {
      return false;
    }
    const deviceUrl = this.getOidcAuthString(OIDC_DEVICE_URL_PATHS);
    if (!deviceUrl) {
      return false;
    }
    const grantType = getOidcGrantType({
      configuredGrantType: this.getOidcAuthString(OIDC_GRANT_TYPE_PATHS),
      refreshToken: this.remoteOidcRefreshToken,
      deviceUrl,
    });
    return grantType === 'urn:ietf:params:oauth:grant-type:device_code';
  }

  private asRemoteAuthWatcher(): DockerRemoteAuthWatcher {
    return this as unknown as DockerRemoteAuthWatcher;
  }

  private asDockerEventsWatcher(): DockerEventsWatcher {
    return this as unknown as DockerEventsWatcher;
  }

  private asDockerImageDetailsWatcher(): DockerImageDetailsWatcher {
    return this as unknown as DockerImageDetailsWatcher;
  }

  getRemoteAuthResolution(auth: DockerRemoteAuthResolutionInput) {
    return getRemoteAuthResolutionState(auth, getFirstConfigString);
  }

  isRemoteAuthInsecureModeEnabled() {
    return this.configuration.auth?.insecure === true;
  }

  handleRemoteAuthFailure(message: string) {
    this.ensureLogger();
    failClosedAuth(message, {
      allowInsecure: this.isRemoteAuthInsecureModeEnabled(),
      logger: this.log,
      insecureFlagName: 'auth.insecure',
    });
  }

  setRemoteAuthorizationHeader(authorizationValue: string) {
    if (!authorizationValue) {
      return;
    }
    const dockerApiWithModem = this.dockerApi as unknown as DockerApiWithMutableModemHeaders;
    if (!dockerApiWithModem.modem) {
      dockerApiWithModem.modem = {};
    }
    dockerApiWithModem.modem.headers = {
      ...(dockerApiWithModem.modem.headers || {}),
      Authorization: authorizationValue,
    };
  }

  private getOidcStateAdapter() {
    return createMutableOidcState({
      getAccessToken: () => this.remoteOidcAccessToken,
      setAccessToken: (value: string | undefined) => {
        this.remoteOidcAccessToken = value;
      },
      getRefreshToken: () => this.remoteOidcRefreshToken,
      setRefreshToken: (value: string | undefined) => {
        this.remoteOidcRefreshToken = value;
      },
      getAccessTokenExpiresAt: () => this.remoteOidcAccessTokenExpiresAt,
      setAccessTokenExpiresAt: (value: number | undefined) => {
        this.remoteOidcAccessTokenExpiresAt = value;
      },
      getDeviceCodeCompleted: () => this.remoteOidcDeviceCodeCompleted,
      setDeviceCodeCompleted: (value: boolean | undefined) => {
        this.remoteOidcDeviceCodeCompleted = value;
      },
    });
  }

  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: used through remote-auth watcher adapter
  private getOidcContext() {
    return {
      watcherName: this.name,
      log: this.log,
      state: this.getOidcStateAdapter(),
      getOidcAuthString: (paths: string[]) => this.getOidcAuthString(paths),
      getOidcAuthNumber: (paths: string[]) => this.getOidcAuthNumber(paths),
      normalizeNumber: normalizeConfigNumberValue,
      sleep: (ms: number) => this.sleep(ms),
      isDeviceCodePollingCancelled: () => this.isWatcherDeregistered,
    };
  }

  /**
   * Sleep utility for polling loops. Extracted as a method for testability.
   */
  async sleep(ms: number): Promise<void> {
    return sleep(ms);
  }

  recordRecentDockerEvent(dockerEvent: unknown): void {
    const recentEvent = toRecentDockerEvent(dockerEvent);
    if (recentEvent) {
      appendBoundedHistoryEntry(this.recentDockerEvents, recentEvent, RECENT_DOCKER_EVENT_LIMIT);
    }
  }

  private recordAliasFilterDecisions(decisions: AliasFilterDecision[]): void {
    decisions.forEach((decision) => {
      appendBoundedHistoryEntry(
        this.recentAliasFilterDecisions,
        decision,
        RECENT_ALIAS_FILTER_DECISION_LIMIT,
      );
    });
  }

  private schedulePendingDiscoverySettleWatch(): void {
    if (this.pendingDiscoverySettleTimeout) {
      clearTimeout(this.pendingDiscoverySettleTimeout);
      delete this.pendingDiscoverySettleTimeout;
    }
    const delayMs = getPendingDiscoverySettleDelayMs(this);
    if (delayMs === undefined || this.isWatcherDeregistered) {
      return;
    }
    this.pendingDiscoverySettleTimeout = setTimeout(() => {
      delete this.pendingDiscoverySettleTimeout;
      // Checks only the held-back containers, not the whole fleet again (#1946). Skips the
      // docker-events debounce: the single-flight guard already queues it behind a running scan.
      void this.watchFromCron({ reason: 'discovery-settle', scope: 'pending-discoveries' }).catch(
        () => undefined,
      );
    }, delayMs);
  }

  /** Whether a pending discovery has settled; if none has, re-arms the timer so none is stranded. */
  hasSettledPendingDiscoveries(): boolean {
    if (getSettledPendingDiscoveryIds(this).length > 0) {
      return true;
    }
    this.schedulePendingDiscoverySettleWatch();
    return false;
  }

  getRecentDockerEvents(options: { sinceMs?: number; limit?: number } = {}): DockerRecentEvent[] {
    const { sinceMs, limit = RECENT_DOCKER_EVENT_LIMIT } = options;
    return filterAndSliceTimestampedHistory(this.recentDockerEvents, sinceMs, limit);
  }

  getRecentAliasFilterDecisions(
    options: { sinceMs?: number; limit?: number } = {},
  ): AliasFilterDecision[] {
    const { sinceMs, limit = RECENT_ALIAS_FILTER_DECISION_LIMIT } = options;
    return filterAndSliceTimestampedHistory(this.recentAliasFilterDecisions, sinceMs, limit);
  }

  async ensureRemoteAuthHeaders() {
    await ensureRemoteAuthHeadersForWatcher(this.asRemoteAuthWatcher());
  }

  applyRemoteAuthHeaders(options: Dockerode.DockerOptions) {
    applyRemoteAuthHeadersForWatcher(this.asRemoteAuthWatcher(), options);
  }

  /**
   * Deregister the component.
   * @returns {Promise<void>}
   */
  async deregisterComponent() {
    this.isWatcherDeregistered = true;
    this.isDockerEventsListenerActive = false;
    this.containerStateAlertTracker?.dispose();
    this.containerStateAlertTracker = undefined;
    // See scanGeneration's declaration: invalidates any scan already in
    // flight so it discards its results instead of emitting them (DR-72).
    this.scanGeneration++;
    forgetControllerLocalEnumeration(this);

    if (this.watchCron) {
      this.watchCron.stop();
      delete this.watchCron;
    }
    if (this.watchCronTimeout) {
      clearTimeout(this.watchCronTimeout);
      delete this.watchCronTimeout;
    }
    if (this.listenDockerEventsTimeout) {
      clearTimeout(this.listenDockerEventsTimeout);
      delete this.listenDockerEventsTimeout;
    }
    if (this.dockerEventsReconnectTimeout) {
      clearTimeout(this.dockerEventsReconnectTimeout);
      delete this.dockerEventsReconnectTimeout;
    }
    this.cleanupDockerEventsStream(true);
    this.schedulePendingDiscoverySettleWatch(); // clears the timer; never reschedules once deregistered
    delete this.watchCronDebounced;
    this.unregisterContainerUpdateApplied?.();
    this.unregisterContainerUpdateApplied = undefined;
    this.clearMaintenanceWindowQueue();
    // See resetCronWatchState() in docker-cron-watch.ts for why this runs
    // on deregister.
    resetCronWatchState(this.asCronWatchWatcher());
  }

  private async maybeFastResyncAfterUpdate(
    payload: import('../../../event/index.js').ContainerUpdateAppliedEvent,
  ): Promise<void> {
    const containerName = event.getContainerUpdateAppliedEventContainerName(payload);
    if (!containerName || (typeof payload === 'object' && payload.phase === 'dryrun')) {
      return;
    }
    const containers = storeContainer.getContainers({ watcher: this.name });
    const currentWatcherAgent = normalizeAgentValue(this.agent);
    // Only match containers owned by THIS watcher's agent — remote-agent rows
    // share the same default watcher name ('local') and would otherwise produce
    // a cross-agent match leaving a stale "update available" badge (#386).
    // UI/API updates emit the bare container name; the trigger path emits
    // `${watcher}_${name}`. Accept both forms (#1595).
    const matched = containers.find(
      (c) =>
        (c.name === containerName || `${c.watcher}_${c.name}` === containerName) &&
        normalizeAgentValue(c.agent) === currentWatcherAgent,
    );
    if (matched) {
      await this.resyncRecreatedContainer(matched);
    }
  }

  async resyncRecreatedContainer(matched: Container): Promise<void> {
    // Gate the fast resync by the maintenance window — if the window is closed, skip
    // the resync scan just as watchFromCron does. Scan scope only: the install scope keeps
    // every detection path running so container state never goes stale.
    if (isScanGatedByMaintenanceWindow(this.configuration) && !this.isMaintenanceWindowOpen()) {
      this.log.debug(
        `Skipping fast resync after update for "${matched.name}" — outside maintenance window`,
      );
      return;
    }
    // Mark the epoch BEFORE starting the resync scan so that any cron scan
    // already in-flight (watchStartedAtMs <= clearedAtMs) is suppressed by
    // the preserveClearedUpdateState guard in container-processing.ts and
    // cannot re-raise a spurious updateAvailable=true badge (#265 regression).
    storeContainer.markPendingFreshStateAfterManualUpdate(matched, Date.now());
    // The update recreated the container, so the stored record still points at the
    // removed one. Re-resolve the replacement by name and refresh just that container.
    const replacementId = await this.findContainerIdByName(matched.name);
    if (replacementId) {
      await this.watchContainer(
        { ...matched, id: replacementId },
        { emitBatchEvent: false, refreshImageDetails: true },
      );
      return;
    }
    await this.watchContainer(matched, { emitBatchEvent: false });
  }

  private async findContainerIdByName(containerName: string): Promise<string | undefined> {
    try {
      const summaries = await this.dockerApi.listContainers({
        all: true,
        filters: { name: [containerName] },
      });
      return summaries.find((summary) => summary.Names?.includes(`/${containerName}`))?.Id;
    } catch (error: unknown) {
      this.log.debug(
        `Unable to resolve the replacement container "${containerName}" (${getErrorMessage(error)})`,
      );
      return undefined;
    }
  }

  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: used through docker-event watcher adapter
  private resetDockerEventsReconnectBackoff() {
    resetDockerEventsReconnectBackoffState(this);
  }

  private cleanupDockerEventsStream(destroy = false) {
    invalidateDockerEventStreamOrchestration(this.asDockerEventsWatcher());
    cleanupDockerEventsStreamState(this, destroy);
  }

  private scheduleDockerEventsReconnect(reason: string, err?: DockerEventsReconnectError) {
    this.ensureLogger();
    scheduleDockerEventsReconnectState(
      this,
      {
        cleanupDockerEventsStream: (destroy = false) => this.cleanupDockerEventsStream(destroy),
        listenDockerEvents: async () => this.listenDockerEvents(),
      },
      reason,
      err,
    );
  }

  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: used through docker-event watcher adapter
  private onDockerEventsStreamFailure(
    stream: DockerEventsFailureStream,
    reason: string,
    err?: DockerEventsFailureError,
  ) {
    onDockerEventsStreamFailureHelper(
      this,
      {
        scheduleDockerEventsReconnect: (failureReason: string, failureError?: unknown) =>
          this.scheduleDockerEventsReconnect(failureReason, failureError),
      },
      stream,
      reason,
      err,
    );
  }

  /**
   * Listen and react to docker events.
   * @return {Promise<void>}
   */
  async listenDockerEvents() {
    await listenDockerEventsOrchestration(this.asDockerEventsWatcher());
  }

  isRecoverableDockerEventParseError(error: DockerEventParseErrorInput) {
    return isRecoverableDockerEventParseErrorHelper(error);
  }

  processDockerEventPayload(
    dockerEventPayload: string,
    shouldTreatRecoverableErrorsAsPartial = false,
    streamGeneration?: number,
  ) {
    return processDockerEventPayloadOrchestration(
      this.asDockerEventsWatcher(),
      dockerEventPayload,
      shouldTreatRecoverableErrorsAsPartial,
      streamGeneration,
    );
  }

  processDockerEvent(dockerEvent: unknown, streamGeneration?: number) {
    if (!this.isWatcherDeregistered) {
      this.containerStateAlertTracker ??= createContainerStateAlertTracker(this);
      this.containerStateAlertTracker.observe(dockerEvent);
    }
    return processDockerEventOrchestration(
      this.asDockerEventsWatcher(),
      dockerEvent,
      streamGeneration,
    );
  }

  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: used through watcher adapters
  private updateContainerFromInspect(
    containerFound: Container,
    containerInspect: DockerContainerInspectPayload,
    context?: event.ContainerLifecycleEventContext,
  ) {
    const logContainer = this.log.child({ container: fullName(containerFound) });

    updateContainerFromInspectState(containerFound, containerInspect, {
      getCustomDisplayNameFromLabels: (labels) => getLabel(labels, ddDisplayName),
      // The patch carries what the labels declare, so it updates the declared layer of
      // the label-owned fields and leaves any Drydock override in force (spec 7.5).
      updateContainer: (id, patch) =>
        storeContainer.updateContainerFields(id, patch, context, { labelOwned: 'declared' }),
      logInfo: (message) => logContainer.info(message),
      applyDerivedLabelFieldsToContainer: (container, labels) =>
        applyEffectiveDockerConfigFromLabels(
          container,
          labels,
          this.configuration,
          (image) => this.getMatchingImgsetConfiguration(image),
          { logger: logContainer, containerName: fullName(containerFound) },
        ),
    });
  }

  onDockerEvent(dockerEventChunk: unknown, streamGeneration?: number) {
    return onDockerEventOrchestration(
      this.asDockerEventsWatcher(),
      dockerEventChunk,
      DOCKER_EVENTS_BUFFER_MAX_BYTES,
      streamGeneration,
    );
  }

  /**
   * Watch containers (called by cron scheduled tasks). Single-flight: see
   * watchFromCronOrchestration() in docker-cron-watch.ts for the coalescing
   * contract (#972).
   * @returns {Promise<*[]>}
   */
  watchFromCron(options: CronWatchOptions = {}): Promise<ContainerReport[]> {
    return watchFromCronOrchestration(this.asCronWatchWatcher(), options);
  }

  private asCronWatchWatcher(): CronWatchOrchestrationWatcher {
    return this as unknown as CronWatchOrchestrationWatcher;
  }

  /**
   * Watch main method.
   * @param options.pendingDiscoveriesOnly - Check only the settled, not-yet-registered
   *   containers (#1946). A slice of the fleet: no prune, no snapshot, `lastScanIncomplete` kept.
   * @returns {Promise<*[]>}
   */
  async watch(options: { pendingDiscoveriesOnly?: boolean } = {}) {
    this.ensureLogger();
    const onlyContainerIds = options.pendingDiscoveriesOnly
      ? new Set(getSettledPendingDiscoveryIds(this))
      : undefined;
    if (onlyContainerIds?.size === 0) {
      return [];
    }
    // Captured before any await; see scanGeneration's declaration. A plain
    // read, not a mint: watch() no longer bumps this itself (DR-72 review
    // finding #3), so a concurrent watch() call elsewhere on this instance
    // reads the same value rather than invalidating this scan.
    const scanGeneration = this.scanGeneration;
    let containers: Container[] = [];
    let containerEnumerationFailed = false;
    const enumerationDiagnostics: { enrichmentErrors: number; retainedContainers?: Container[] } = {
      enrichmentErrors: 0,
    };
    const digestCachePollCycle = startDigestCachePollCycleForRegistries();

    // Dispatch event to notify start watching
    event.emitWatcherStart(this);

    // List images to watch
    try {
      containers = await this.getContainers(enumerationDiagnostics, {
        scanGeneration,
        onlyContainerIds,
      });
    } catch (e: unknown) {
      this.log.warn(
        `Error when trying to get the list of the containers to watch (${getErrorMessage(e)})`,
      );
      containerEnumerationFailed = true;
    }
    if (!onlyContainerIds) {
      this.lastScanIncomplete =
        containerEnumerationFailed || enumerationDiagnostics.enrichmentErrors > 0;
    }
    if (enumerationDiagnostics.enrichmentErrors > 0) {
      this.log.warn(
        `Container enumeration degraded: ${enumerationDiagnostics.enrichmentErrors} container(s) could not be inspected this cycle; suppressing the watcher snapshot so the controller keeps its last-known state`,
      );
    }
    try {
      if (this.isCronWatchInProgress) {
        containers = containers.filter((container) => {
          const shouldSkip = consumeFreshContainerScheduledPollSkip(container.id);
          if (shouldSkip) {
            this.log.debug(
              `${fullName(container)} - Skipping scheduled poll because a registry webhook already triggered an immediate check`,
            );
          }
          return !shouldSkip;
        });
      }

      const containerReportsSettled = await allSettledWithDockerWatchConcurrency(
        containers,
        (container) =>
          this.watchContainer(container, { useRegistryPollCache: true, scanGeneration }),
      );
      if (scanGeneration !== this.scanGeneration) {
        this.log.debug(
          'Discarding the results of this scan because the watcher was deregistered while it was still processing containers',
        );
        return [];
      }
      const containerReports: ContainerReport[] = [];
      for (const [index, containerReport] of containerReportsSettled.entries()) {
        if (containerReport.status === 'fulfilled') {
          containerReports.push(containerReport.value);
          continue;
        }
        const message = getErrorMessage(containerReport.reason);
        this.log.warn(
          `Error when processing container ${fullName(containers[index])} (${message})`,
        );
        const fallbackContainerReport = buildFallbackContainerReport(containers[index], message);
        await event.emitContainerReport(fallbackContainerReport);
        // Rechecked after the awaited emit above: a handler on it can run
        // long enough for deregisterComponent() to land mid-loop.
        if (scanGeneration !== this.scanGeneration) {
          this.log.debug(
            'Discarding the results of this scan because the watcher was deregistered while emitting a fallback container report',
          );
          return [];
        }
        containerReports.push(fallbackContainerReport);
      }
      if (
        !onlyContainerIds &&
        (containerEnumerationFailed || enumerationDiagnostics.enrichmentErrors > 0)
      ) {
        markScanIncomplete(containerReports);
      }
      if (onlyContainerIds) {
        markScanPartial(containerReports);
      }
      const retainedContainers = enumerationDiagnostics.retainedContainers ?? [];
      setRetainedContainers(containerReports, retainedContainers);
      await event.emitContainerReports(containerReports.filter((report) => !report.superseded));
      // Rechecked after the awaited batch emit above, before lastRunAt and
      // the snapshot: same handler-duration race as the fallback emit loop.
      if (scanGeneration !== this.scanGeneration) {
        this.log.debug(
          'Discarding the results of this scan because the watcher was deregistered while emitting the batch container report',
        );
        return [];
      }
      this.lastRunAt = new Date().toISOString();
      // Skip the snapshot emit when container enumeration itself failed, or
      // when per-container image-detail enrichment dropped one or more
      // containers. The snapshot is authoritative — the controller prunes
      // everything not in `containers` — so emitting a short or empty list
      // after a transient docker / socket-proxy hiccup would wipe the
      // controller's view of this agent (issues #362, #386). Per-container
      // reports are still emitted above; only the authoritative prune is
      // deferred until a fully clean cycle. Preserve last-known state.
      if (
        !onlyContainerIds &&
        !containerEnumerationFailed &&
        enumerationDiagnostics.enrichmentErrors === 0
      ) {
        await event.emitWatcherSnapshot({
          watcher: {
            type: this.type,
            name: this.name,
            configuration: this.maskConfiguration() as Record<string, unknown>,
            metadata: this.getMetadata(),
          },
          containers: [
            ...containerReports.map((containerReport) => containerReport.container),
            ...retainedContainers,
          ],
        });
      }
      return containerReports;
    } finally {
      endDigestCachePollCycleForRegistries(digestCachePollCycle);
      // Dispatch event to notify stop watching
      event.emitWatcherStop(this);
      // Stale scan (see scanGeneration's declaration): leave lastRunAt as the
      // torn-down watcher last set it rather than overwrite it here.
      if (scanGeneration === this.scanGeneration) {
        this.lastRunAt = new Date().toISOString();
      }
    }
  }

  /**
   * Watch a Container.
   * @param container
   * @param options.emitBatchEvent - When true, also emit a single-element
   *   `emitContainerReports` event so that batch-mode triggers fire for
   *   standalone per-container scans. Must be false (default) when called
   *   from the bulk `watch()` loop because that path emits its own
   *   `emitContainerReports` for the full set at the end.
   * @param options.scanGeneration - Only supplied by the bulk `watch()` loop;
   *   see scanGeneration's declaration. When present, a mismatch against the
   *   live generation at emission time (i.e. the watcher was deregistered
   *   mid-scan) skips the store write and report emission (DR-72).
   * @returns {Promise<*>}
   */
  async watchContainer(container: Container, options: DockerContainerWatchOptions = {}) {
    return watchDockerContainer(
      this as unknown as Parameters<typeof watchDockerContainer>[0],
      container,
      options,
    );
  }

  refreshInventory = createDockerInventoryRefresh(
    this as unknown as DockerInventoryWatcher,
    getContainersFromSameDockerSource,
  );

  /**
   * Get all containers to watch.
   * @param options.scanGeneration - See scanGeneration's declaration. When
   *   present, a mismatch found after listContainers() settles skips the
   *   prune below (DR-72 review finding #2).
   * @param options.onlyContainerIds - Return only these (#1946). A slice of the fleet, so
   *   the prune and gauge below are skipped: pruning against it would delete the rest.
   * @returns {Promise<unknown[]>}
   */
  async getContainers(
    diagnostics?: { enrichmentErrors: number },
    options: { scanGeneration?: number; onlyContainerIds?: ReadonlySet<string> } = {},
  ): Promise<Container[]> {
    this.ensureLogger();
    // Captured before the first await so two concurrent getContainers()
    // calls (the agent API's watch() can run alongside a scheduled/event
    // scan through watchFromCronOrchestration()) each get a distinct,
    // correctly-ordered generation number.
    const enumerationGeneration = ++this.controllerLocalEnumerationGeneration;
    await this.ensureRemoteAuthHeaders();
    let containersFromTheStore: Container[] = [];
    let sameSourceContainersFromTheStore: Container[] = [];
    try {
      const currentWatcherAgent = normalizeAgentValue(this.agent);
      containersFromTheStore = storeContainer
        .getContainers({
          watcher: this.name,
        })
        // Only prune containers owned by THIS watcher's agent. Remote agent
        // containers are stored under the same default watcher name ('local')
        // as the controller's own watcher, so an unscoped query would let the
        // controller's local prune delete every agent's containers each cycle
        // (#386).
        .filter(
          (storedContainer) => normalizeAgentValue(storedContainer.agent) === currentWatcherAgent,
        );
    } catch (e: unknown) {
      this.log.warn(
        `Error when trying to get the existing containers from the store (${getErrorMessage(e)})`,
      );
    }
    try {
      sameSourceContainersFromTheStore = getContainersFromSameDockerSource(this, [
        ...storeContainer.getContainersRaw(),
      ]);
    } catch (e: unknown) {
      this.log.warn(
        `Error when trying to get same-source containers from the store (${getErrorMessage(e)})`,
      );
      sameSourceContainersFromTheStore = [...containersFromTheStore];
    }
    const listContainersOptions: Dockerode.ContainerListOptions = {};
    if (this.configuration.watchall) {
      listContainersOptions.all = true;
    }
    const containers = (await this.dockerApi.listContainers(
      listContainersOptions,
    )) as unknown as DockerContainerSummaryLike[];
    // getContainers() can still be in flight when deregisterComponent()
    // already called forgetControllerLocalEnumeration(this). Recording the
    // claim set here would resurrect it for a dead watcher, permanently
    // blocking any agent that reuses that container id (nothing else ever
    // clears a claim for a watcher that's gone). The generation check
    // guards the sibling race: the agent API's watch() can call
    // getContainers() directly while a scheduled/event scan runs through
    // watchFromCronOrchestration(), so two calls can overlap and an older
    // one's listContainers() result can settle after a newer one. Only the
    // newest generation's result gets recorded.
    if (
      !this.isWatcherDeregistered &&
      enumerationGeneration === this.controllerLocalEnumerationGeneration
    ) {
      recordControllerLocalEnumeration(
        this,
        containers.map((container) => container.Id),
      );
    }

    const swarmServiceLabelsCache = new Map<string, Promise<Record<string, string>>>();
    const failedServiceLookups = new Map<string, unknown>();
    const effectiveContainers: DockerContainerSummaryWithLabels[] =
      await mapWithDockerWatchConcurrency(containers, async (container) => ({
        ...container,
        Labels: await this.getEffectiveContainerLabels(
          container,
          swarmServiceLabelsCache,
          false,
          failedServiceLookups,
        ),
      }));
    const {
      containersWithResolvedLabels,
      unreadContainerIds,
      transientFailures: unreadServiceCount,
    } = restoreStoredServiceLabels(
      containers,
      effectiveContainers,
      containersFromTheStore,
      failedServiceLookups,
    );

    // Filter on containers to watch
    const watchFilter = buildContainerWatchFilter(this.configuration);
    const filteredContainers = containersWithResolvedLabels.filter((container) =>
      shouldWatchContainer(
        getLabel(container.Labels, ddWatch),
        this.configuration.watchbydefault,
        watchFilter,
        container.Names,
        container.Labels,
      ),
    );
    const { containersToWatch, skippedContainerIds, decisions } = filterRecreatedContainerAliases(
      filteredContainers,
      containersFromTheStore,
    );
    this.recordAliasFilterDecisions(decisions);
    const { onlyContainerIds } = options;
    const settled = getSettledContainersToWatch(
      containersToWatch,
      containersFromTheStore,
      this,
      onlyContainerIds,
    );
    this.schedulePendingDiscoverySettleWatch();
    const enrichmentResults = await mapWithDockerWatchConcurrency(settled, (container) =>
      this.addImageDetailsToContainer(container, {
        includeTags: getLabel(container.Labels, ddTagInclude),
        excludeTags: getLabel(container.Labels, ddTagExclude),
        transformTags: getLabel(container.Labels, ddTagTransform),
        tagFamily: getLabel(container.Labels, ddTagFamily),
        tagPinInfo: getLabel(container.Labels, ddTagPinInfo),
        tagCeiling: getLabel(container.Labels, ddTagCeiling),
        tagStops: getLabel(container.Labels, ddTagStops),
        linkTemplate: getLabel(container.Labels, ddLinkTemplate),
        portLabel: getLabel(container.Labels, ddPortLabel),
        displayName: getLabel(container.Labels, ddDisplayName),
        displayIcon: getLabel(container.Labels, ddDisplayIcon),
        ...resolveTriggerLabelOverrides(container.Labels),
        registryLookupImage: getLabel(container.Labels, ddRegistryLookupImage),
        registryLookupUrl: getLabel(container.Labels, ddRegistryLookupUrl),
      }).catch((error: unknown) => {
        const errorMessage = getErrorMessage(error);
        this.log.warn(
          `${container.Names?.[0]?.replace(/^\//, '') || container.Id?.substring(0, 12)}: Failed to fetch image detail (${errorMessage})`,
        );
        return error instanceof Error ? error : new Error(String(error));
      }),
    );
    // A thrown enrichment failure (e.g. a transient docker / socket-proxy
    // hiccup during image inspect) drops that container from the result set.
    // Surface the count so `watch()` can suppress the authoritative watcher
    // snapshot rather than prune the dropped containers off the controller
    // (issue #386). `undefined` results are intentional skips (e.g. podman
    // pod infra containers) and are not counted as errors.
    if (diagnostics) {
      diagnostics.enrichmentErrors =
        unreadServiceCount + enrichmentResults.filter((result) => result instanceof Error).length;
    }
    const containersToReturn = enrichmentResults.filter(
      (result): result is Container => !(result instanceof Error) && result != null,
    );

    // deregisterComponent() can land while listContainers() above is still
    // pending; pruning off a listing gathered for a scan nobody wants any
    // more could delete or update persisted container state on its behalf.
    // Skip the prune (and the gauge update below, scoped to this watcher's
    // type+name and no more meaningful once it's torn down) once that
    // happens (DR-72 review finding #2).
    if (options.scanGeneration !== undefined && options.scanGeneration !== this.scanGeneration) {
      this.log.debug('Skipping prune - the watcher was deregistered while listing containers');
      return containersToReturn;
    }

    if (onlyContainerIds) {
      return containersToReturn;
    }

    // Prune old containers from the store (#869; see getStillInWatchScopeContainerIds in docker-helpers.ts).
    const stillInWatchScopeContainerIds = getStillInWatchScopeContainerIds(
      containersWithResolvedLabels,
      filteredContainers,
      containersFromTheStore,
    );
    for (const id of unreadContainerIds) {
      stillInWatchScopeContainerIds.add(id);
    }
    try {
      await pruneOldContainers(containersToReturn, containersFromTheStore, this.dockerApi, {
        forceRemoveContainerIds: skippedContainerIds,
        sameSourceContainersFromStore: sameSourceContainersFromTheStore,
        stillInWatchScopeContainerIds,
        diagnostics,
      });
    } catch (e: unknown) {
      this.log.warn(`Error when trying to prune the old containers (${getErrorMessage(e)})`);
    }
    getWatchContainerGauge()?.set(
      {
        type: this.type,
        name: this.name,
      },
      containersToReturn.length,
    );

    return containersToReturn;
  }

  async getSwarmServiceLabels(
    serviceId: string,
    containerId: string,
    strict = false,
    failedLookups?: Map<string, unknown>,
  ): Promise<Record<string, string>> {
    this.ensureLogger();
    if (typeof this.dockerApi.getService !== 'function') {
      if (strict) throw new Error('Docker API does not support service inspection');
      this.log.debug(
        `Docker API does not support getService; skipping swarm label lookup for container ${containerId}`,
      );
      return {};
    }

    try {
      const swarmService = await this.dockerApi.getService(serviceId).inspect();
      const serviceLabels = swarmService?.Spec?.Labels || {};
      const taskContainerLabels = swarmService?.Spec?.TaskTemplate?.ContainerSpec?.Labels || {};

      const hasDeployLabels = Object.keys(serviceLabels).length > 0;
      const hasTaskLabels = Object.keys(taskContainerLabels).length > 0;
      if (!hasDeployLabels && !hasTaskLabels) {
        this.log.debug(
          `Swarm service ${serviceId} (container ${containerId}) has no labels in Spec.Labels or TaskTemplate.ContainerSpec.Labels`,
        );
      } else {
        this.log.debug(
          `Swarm service ${serviceId} (container ${containerId}): deploy labels=${
            Object.keys(serviceLabels)
              .filter((k) => k.startsWith('dd.'))
              .join(',') || 'none'
          }, task labels=${
            Object.keys(taskContainerLabels)
              .filter((k) => k.startsWith('dd.'))
              .join(',') || 'none'
          }`,
        );
      }

      return {
        ...serviceLabels,
        ...taskContainerLabels,
      };
    } catch (e: unknown) {
      if (strict) throw e;
      failedLookups?.set(serviceId, e);
      this.log.warn(
        `Unable to inspect swarm service ${serviceId} for container ${containerId} (${getErrorMessage(
          e,
        )}); deploy-level labels will not be available`,
      );
      return {};
    }
  }

  async getEffectiveContainerLabels(
    container: DockerContainerSummaryLike,
    serviceLabelsCache: Map<string, Promise<Record<string, string>>>,
    strict = false,
    failedLookups?: Map<string, unknown>,
  ): Promise<Record<string, string>> {
    const containerLabels = await getOperatorAccessLabels(container, this);
    const serviceId = containerLabels[SWARM_SERVICE_ID_LABEL];

    if (!serviceId) {
      return containerLabels;
    }

    if (!serviceLabelsCache.has(serviceId)) {
      serviceLabelsCache.set(
        serviceId,
        this.getSwarmServiceLabels(serviceId, container.Id, strict, failedLookups),
      );
    }
    const swarmServiceLabels = await serviceLabelsCache.get(serviceId);

    // Keep container labels as highest-priority override.
    return {
      ...(swarmServiceLabels || {}),
      ...containerLabels,
    };
  }

  getMatchingImgsetConfiguration(
    parsedImage: Parameters<typeof getMatchingImgsetConfigurationState>[0],
  ) {
    return getMatchingImgsetConfigurationState(parsedImage, this.configuration.imgset);
  }

  /** Whether the registry still serves the manifest `digest` (a lag target a tag has moved off). */
  async probeChannelManifest(container: Container, digest: string): Promise<boolean> {
    return runWithRegistryMirrors(await this.daemonRegistryMirrors.getActive(), () =>
      probeManifestDigest(container, digest),
    );
  }

  /**
   * Find new version for a Container.
   */

  async findNewVersion(
    container: Container,
    logContainer: ContainerWatchLogger,
    options: FindNewVersionOptions = {},
  ) {
    const tagPolicy = resolveEffectiveContainerTagPolicy(
      container,
      this.configuration.tag,
      (image) => this.getMatchingImgsetConfiguration(image),
    );
    // The watcher enumerates containers fresh from Docker, so a rejected major/minor line
    // lives only in the stored policy; fold it in so candidate selection can skip the line.
    const { tagFamily, tagCeiling, tagStops } = tagPolicy;
    const watchedContainer = withStoredSkipTags(
      { ...container, tagFamily, tagCeiling, tagStops },
      storeContainer.getContainer(container.id)?.updatePolicy?.skipTags,
    );
    return runWithRegistryMirrors(await this.daemonRegistryMirrors.getActive(), () =>
      findNewVersionState(watchedContainer, logContainer, {
        ...options,
        pinInfoEnabled: tagPolicy.tagPinInfo,
      }),
    );
  }

  /**
   * Add image detail to Container.
   */
  async addImageDetailsToContainer(
    container: DockerImageDetailsContainer,
    labelOverrides: ContainerLabelOverrides = {},
    options: { requireImageDetails?: boolean } = {},
  ) {
    return addImageDetailsToContainerOrchestration(
      this.asDockerImageDetailsWatcher(),
      container,
      labelOverrides,
      this.getDockerImageDetailsHelpers(),
      options,
    );
  }

  private getDockerImageDetailsHelpers() {
    return createDockerImageDetailsHelpers(
      this as unknown as Parameters<typeof createDockerImageDetailsHelpers>[0],
    );
  }

  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: used through image-detail helper adapter
  private resolveImageName(imageName: string, image: unknown, containerName?: string) {
    const imageRecord = image as DockerImageInspectPayloadLike;
    let imageNameToParse = imageName;
    if (imageNameToParse.includes('sha256:')) {
      // Hybrid form: image:tag@sha256:digest — a colon (for the tag) appears
      // before the '@sha256:' suffix. The deploy ref already carries an
      // authoritative tag — return it directly without consulting RepoTags.
      const atDigestIndex = imageNameToParse.indexOf('@sha256:');
      if (imageNameToParse.lastIndexOf(':', atDigestIndex) > 0) {
        const parsedHybrid = parse(imageNameToParse.substring(0, atDigestIndex));
        if (parsedHybrid.tag) {
          return parsedHybrid;
        }
      }
      // Raw image ID (sha256:...) or digest-pinned ref without a tag
      // (image@sha256:...): need a tag from RepoTags, or fall back to
      // resolveDigestOnlyImage.
      if (!imageRecord.RepoTags || imageRecord.RepoTags.length === 0) {
        this.ensureLogger();
        const namePrefix = containerName ? `${containerName}: ` : '';
        this.log.warn(
          `${namePrefix}Cannot get a reliable tag for this image [${imageNameToParse}]`,
        );
        return this.resolveDigestOnlyImage(imageRecord, imageNameToParse);
      }
      [imageNameToParse] = imageRecord.RepoTags;
    }
    return parse(imageNameToParse);
  }

  /**
   * Build a parsed image reference for a digest-only image (no RepoTags).
   * Uses RepoDigests to extract the image name when available, otherwise
   * falls back to a minimal representation so the container remains visible.
   */
  private resolveDigestOnlyImage(imageRecord: DockerImageInspectPayloadLike, rawName: string) {
    if (imageRecord.RepoDigests && imageRecord.RepoDigests.length > 0) {
      const repoDigest = imageRecord.RepoDigests[0];
      const atIndex = repoDigest.indexOf('@');
      if (atIndex > 0) {
        const imageRef = repoDigest.substring(0, atIndex);
        const parsed = parse(imageRef);
        // Use the sha256 digest as the tag since no tag is available
        const digest = repoDigest.substring(atIndex + 1);
        return { ...parsed, tag: digest };
      }
    }
    // No useful metadata at all — use a truncated digest as the tag
    const digest = rawName.startsWith('sha256:') ? rawName : `sha256:${rawName}`;
    return { path: digest, tag: 'unknown' };
  }

  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: used through image-detail helper adapter
  private resolveTagName(
    parsedImage: ParsedImageReferenceLike,
    image: unknown,
    inspectTagPath: string | undefined,
    transformTagsFromLabel: string | undefined,
    containerId: string,
    inspectTagVersionOnly?: boolean,
  ) {
    let tagName = parsedImage.tag || 'latest';
    if (inspectTagPath) {
      const semverTagFromInspect = getSemverTagFromInspectPath(
        image,
        inspectTagPath,
        transformTagsFromLabel,
      );
      if (semverTagFromInspect) {
        if (!inspectTagVersionOnly) {
          tagName = semverTagFromInspect; // default: overwrite tag (behavior unchanged)
        }
        // dual-write happens in orchestration.ts softwareVersion field, not here
      } else {
        this.ensureLogger();
        this.log.debug(
          `No semver value found at inspect path ${inspectTagPath} for container ${containerId}; falling back to parsed image tag`,
        );
      }
    }
    return tagName;
  }

  /**
   * Process a Container with result and map to a containerReport.
   * @param containerWithResult
   * @return {*}
   */
  mapContainerToContainerReport(containerWithResult: Container, watchStartedAtMs?: number) {
    this.ensureLogger();
    return mapContainerToContainerReportState(
      containerWithResult,
      {
        ensureLogger: () => this.ensureLogger(),
        log: this.log,
      },
      watchStartedAtMs,
    );
  }
}
export default Docker;
export {
  filterBySegmentCount as testable_filterBySegmentCount,
  filterRecreatedContainerAliases as testable_filterRecreatedContainerAliases,
  getContainerDisplayName as testable_getContainerDisplayName,
  getContainerName as testable_getContainerName,
  getCurrentPrefix as testable_getCurrentPrefix,
  getFirstDigitIndex as testable_getFirstDigitIndex,
  getImageForRegistryLookup as testable_getImageForRegistryLookup,
  getImageReferenceCandidatesFromPattern as testable_getImageReferenceCandidatesFromPattern,
  getImgsetSpecificity as testable_getImgsetSpecificity,
  getInspectValueByPath as testable_getInspectValueByPath,
  getLabel as testable_getLabel,
  getOldContainers as testable_getOldContainers,
  normalizeConfigNumberValue as testable_normalizeConfigNumberValue,
  normalizeContainer as testable_normalizeContainer,
  pruneOldContainers as testable_pruneOldContainers,
  shouldUpdateDisplayNameFromContainerName as testable_shouldUpdateDisplayNameFromContainerName,
};
