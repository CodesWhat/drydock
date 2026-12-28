import type Dockerode from 'dockerode';
import type { Container } from '../../../model/container.js';
import * as storeContainer from '../../../store/container.js';
import { getErrorMessage, getErrorMessageProperty } from '../../../util/error.js';
import { processDockerEvent as processDockerEventState } from './container-event-update.js';
import {
  type DockerEventTimestamp,
  formatDockerEventsSince,
  getDockerEventsOptions,
  getDockerEventTimestamp,
  parseDockerSystemTime,
  shouldAttemptBufferedPayloadParse,
  splitDockerEventChunk,
} from './docker-events.js';
import { resolveOperatorAccessLabels } from './image-label-provenance.js';

interface DockerContainerHandle {
  inspect: () => Promise<unknown>;
}

interface DockerEventsStream {
  on: (event: string, listener: (...args: unknown[]) => void) => unknown;
  pause?: () => void;
  resume?: () => void;
  destroy?: () => void;
}

interface DockerEventOrchestrationWatcher {
  log: {
    info: (message: string) => void;
    warn: (message: string) => void;
    debug: (message: unknown) => void;
  };
  configuration: {
    watchevents: boolean;
  };
  dockerApi: {
    getContainer: (id: string) => DockerContainerHandle;
    getImage: (imageRef: string) => { inspect: () => Promise<unknown> };
    info?: () => Promise<unknown>;
    getEvents: (
      options: Dockerode.GetEventsOptions,
      callback: (error?: unknown, stream?: DockerEventsStream) => void,
    ) => void;
  };
  watchCronDebounced?: (reason?: string) => void;
  isWatcherDeregistered?: boolean;
  dockerEventsReconnectAttempt?: number;
  dockerEventsReconnectTimeout?: ReturnType<typeof setTimeout>;
  isDockerEventsListenerActive: boolean;
  dockerEventsBuffer: string;
  dockerEventsStream?: DockerEventsStream;
  ensureLogger: () => void;
  ensureRemoteAuthHeaders: () => Promise<void>;
  scheduleDockerEventsReconnect: (reason: string, error?: unknown) => void;
  cleanupDockerEventsStream: (destroy?: boolean) => void;
  resetDockerEventsReconnectBackoff: () => void;
  onDockerEventsStreamFailure: (
    stream: DockerEventsStream,
    reason: string,
    error?: unknown,
  ) => void;
  onDockerEvent: (dockerEventChunk: unknown, streamGeneration?: number) => Promise<void>;
  processDockerEventPayload: (
    dockerEventPayload: string,
    shouldTreatRecoverableErrorsAsPartial?: boolean,
    streamGeneration?: number,
  ) => Promise<boolean>;
  processDockerEvent: (dockerEvent: unknown, streamGeneration?: number) => Promise<void>;
  recordRecentDockerEvent: (dockerEvent: unknown) => void;
  updateContainerFromInspect: (containerFound: Container, containerInspect: unknown) => void;
  isRecoverableDockerEventParseError: (error: unknown) => boolean;
  recreateDockerClient?: () => Promise<void>;
}

interface DockerEventStreamState {
  generation: number;
  processingTail: Promise<void>;
  /** A stream has been established at least once. */
  hasConnected: boolean;
  /** Daemon clock read once, so a reconnect before any event still has a cursor. */
  baselineTimestamp?: DockerEventTimestamp;
  /** Newest daemon event timestamp processed. */
  lastEventTimestamp?: DockerEventTimestamp;
  /** A `since` request failed, so replay can't be trusted until a clean stream. */
  sinceFailed: boolean;
  /** Replayed events at or before this daemon time were already processed. */
  replayFloor?: DockerEventTimestamp;
}

const dockerEventStreamState = new WeakMap<
  DockerEventOrchestrationWatcher,
  DockerEventStreamState
>();

function getDockerEventStreamState(
  watcher: DockerEventOrchestrationWatcher,
): DockerEventStreamState {
  let state = dockerEventStreamState.get(watcher);
  if (!state) {
    state = {
      generation: 0,
      processingTail: Promise.resolve(),
      hasConnected: false,
      sinceFailed: false,
    };
    dockerEventStreamState.set(watcher, state);
  }
  return state;
}

export function invalidateDockerEventStreamOrchestration(
  watcher: DockerEventOrchestrationWatcher,
): void {
  const state = getDockerEventStreamState(watcher);
  state.generation += 1;
  state.processingTail = Promise.resolve();
  watcher.dockerEventsBuffer = '';
}

function isCurrentStreamGeneration(
  watcher: DockerEventOrchestrationWatcher,
  streamGeneration: number | undefined,
): boolean {
  return (
    streamGeneration === undefined ||
    getDockerEventStreamState(watcher).generation === streamGeneration
  );
}

/**
 * A preflight step (recreateDockerClient / ensureRemoteAuthHeaders) awaits,
 * during which deregisterComponent() can flip isDockerEventsListenerActive to
 * false and bump the stream generation, or a newer listenDockerEventsOrchestration
 * call can bump the generation on its own without deactivating the watcher.
 * Neither condition implies the other, so both are checked before acting on
 * a preflight step that resumed after the fact.
 */
function isDockerEventsListenerStale(
  watcher: DockerEventOrchestrationWatcher,
  entryStreamGeneration: number,
): boolean {
  return (
    !watcher.isDockerEventsListenerActive ||
    !isCurrentStreamGeneration(watcher, entryStreamGeneration)
  );
}

function logChunkProcessingFailure(watcher: DockerEventOrchestrationWatcher, error: unknown): void {
  watcher.log.debug(
    `Unable to process Docker event stream chunk (${getErrorMessageProperty(error)})`,
  );
}

function enqueueDockerEventChunk(
  watcher: DockerEventOrchestrationWatcher,
  stream: DockerEventsStream,
  streamGeneration: number,
  chunk: unknown,
): Promise<void> {
  stream.pause?.();
  const state = getDockerEventStreamState(watcher);
  const previousTail = state.processingTail.catch((error: unknown) => {
    logChunkProcessingFailure(watcher, error);
  });
  let processingTask: Promise<void>;
  processingTask = previousTail
    .then(async () => {
      if (
        watcher.dockerEventsStream !== stream ||
        !isCurrentStreamGeneration(watcher, streamGeneration)
      ) {
        return;
      }
      await watcher.onDockerEvent(chunk, streamGeneration);
    })
    .catch((error: unknown) => {
      logChunkProcessingFailure(watcher, error);
    })
    .finally(() => {
      if (
        state.processingTail === processingTask &&
        watcher.dockerEventsStream === stream &&
        isCurrentStreamGeneration(watcher, streamGeneration)
      ) {
        stream.resume?.();
      }
    });
  state.processingTail = processingTask;
  return processingTask;
}

const BASELINE_READ_TIMEOUT_MS = 5000;

/**
 * Read the daemon clock (never the local one, remote hosts skew) the first time
 * a stream is about to open with no cursor. Failure is non-fatal: the stream
 * still connects and a later reconnect tries again.
 */
async function readDockerEventsBaseline(
  watcher: DockerEventOrchestrationWatcher,
  state: DockerEventStreamState,
  entryStreamGeneration: number,
): Promise<void> {
  if (state.baselineTimestamp !== undefined || state.lastEventTimestamp !== undefined) {
    return;
  }
  if (typeof watcher.dockerApi.info !== 'function') {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const info = await Promise.race([
      watcher.dockerApi.info(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('timed out reading the daemon clock')),
          BASELINE_READ_TIMEOUT_MS,
        );
      }),
    ]);
    if (isDockerEventsListenerStale(watcher, entryStreamGeneration)) {
      return;
    }
    state.baselineTimestamp = parseDockerSystemTime(info);
    if (state.baselineTimestamp === undefined) {
      watcher.log.debug('Docker daemon info carried no usable SystemTime');
    }
  } catch (e: unknown) {
    watcher.log.debug(`Unable to read the Docker daemon clock (${getErrorMessageProperty(e)})`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Listen and react to docker events.
 */
export async function listenDockerEventsOrchestration(
  watcher: DockerEventOrchestrationWatcher,
): Promise<void> {
  watcher.ensureLogger();
  if (!watcher.log || typeof watcher.log.info !== 'function') {
    return;
  }
  if (!watcher.configuration.watchevents || !watcher.isDockerEventsListenerActive) {
    return;
  }
  if (watcher.dockerEventsReconnectTimeout) {
    clearTimeout(watcher.dockerEventsReconnectTimeout);
    watcher.dockerEventsReconnectTimeout = undefined;
  }

  const entryStreamGeneration = getDockerEventStreamState(watcher).generation;

  if (watcher.recreateDockerClient) {
    try {
      await watcher.recreateDockerClient();
    } catch (e: unknown) {
      if (isDockerEventsListenerStale(watcher, entryStreamGeneration)) {
        return;
      }
      const errorMessage = getErrorMessageProperty(e);
      watcher.log.warn(`Unable to recreate Docker client during reconnect (${errorMessage})`);
      watcher.scheduleDockerEventsReconnect('client recreation failure', e);
      return;
    }
  }

  try {
    await watcher.ensureRemoteAuthHeaders();
  } catch (e: unknown) {
    if (isDockerEventsListenerStale(watcher, entryStreamGeneration)) {
      return;
    }
    const errorMessage = getErrorMessageProperty(e);
    watcher.log.warn(
      `Unable to initialize remote watcher auth for docker events (${errorMessage})`,
    );
    watcher.scheduleDockerEventsReconnect('auth initialization failure', e);
    return;
  }

  if (isDockerEventsListenerStale(watcher, entryStreamGeneration)) {
    return;
  }

  // A baseline read only now (the first read failed) can't cover a gap that
  // opened before it, so this connection can't trust it for replay.
  const preReadState = getDockerEventStreamState(watcher);
  const hadCursor =
    preReadState.lastEventTimestamp !== undefined || preReadState.baselineTimestamp !== undefined;
  await readDockerEventsBaseline(watcher, preReadState, entryStreamGeneration);
  if (isDockerEventsListenerStale(watcher, entryStreamGeneration)) {
    return;
  }

  watcher.cleanupDockerEventsStream(true);
  const requestedStreamGeneration = getDockerEventStreamState(watcher).generation;
  watcher.dockerEventsBuffer = '';
  watcher.log.info('Listening to docker events');
  const eventStreamState = getDockerEventStreamState(watcher);
  // A processed event always wins over the daemon-time baseline.
  const cursorTimestamp = eventStreamState.lastEventTimestamp ?? eventStreamState.baselineTimestamp;
  const isReconnect = eventStreamState.hasConnected;
  const useSince =
    isReconnect && hadCursor && cursorTimestamp !== undefined && !eventStreamState.sinceFailed;
  const options: Dockerode.GetEventsOptions = getDockerEventsOptions(
    useSince ? formatDockerEventsSince(cursorTimestamp) : undefined,
  );
  watcher.dockerApi.getEvents(options, (err, stream) => {
    if (err) {
      if (!isCurrentStreamGeneration(watcher, requestedStreamGeneration)) {
        return;
      }
      if (useSince) {
        // A daemon that rejects `since` must not loop forever: drop it next time.
        eventStreamState.sinceFailed = true;
      }
      const errorMessage = getErrorMessageProperty(err);
      if (watcher.log && typeof watcher.log.warn === 'function') {
        watcher.log.warn(`Unable to listen to Docker events [${errorMessage}]`);
        watcher.log.debug(err);
      }
      watcher.scheduleDockerEventsReconnect('connection failure', err);
    } else {
      if (!isCurrentStreamGeneration(watcher, requestedStreamGeneration)) {
        (stream as DockerEventsStream).destroy?.();
        return;
      }
      const dockerEventsStream = stream as DockerEventsStream;
      watcher.dockerEventsStream = dockerEventsStream;
      const streamGeneration = requestedStreamGeneration;
      const reconnectAttempts = watcher.dockerEventsReconnectAttempt ?? 0;
      watcher.resetDockerEventsReconnectBackoff();
      // Full reconcile only when replay can't be trusted: the daemon event log is
      // bounded and lost on a daemon restart, which is the usual cause of a gap.
      // With neither a cursor nor a baseline there is nothing to replay from.
      const replayUntrusted =
        reconnectAttempts > 1 ||
        eventStreamState.sinceFailed ||
        cursorTimestamp === undefined ||
        !hadCursor;
      eventStreamState.replayFloor = useSince ? cursorTimestamp : undefined;
      eventStreamState.sinceFailed = false;
      eventStreamState.hasConnected = true;
      // A saved clock baseline can predate a failed first subscription. Replay
      // begins on reconnect, so reconcile when the first stream actually opens.
      if (!isReconnect && typeof watcher.dockerApi.info === 'function') {
        watcher.watchCronDebounced?.('docker-events-initial');
      } else if (isReconnect && replayUntrusted) {
        watcher.log.info('Docker events stream re-established; scheduling a reconcile scan');
        watcher.watchCronDebounced?.('docker-events-reconnect');
      }
      dockerEventsStream.on('data', (chunk: unknown) =>
        enqueueDockerEventChunk(watcher, dockerEventsStream, streamGeneration, chunk),
      );
      dockerEventsStream.on('error', (streamError: unknown) =>
        watcher.onDockerEventsStreamFailure(dockerEventsStream, 'error', streamError),
      );
      dockerEventsStream.on('close', () =>
        watcher.onDockerEventsStreamFailure(dockerEventsStream, 'close'),
      );
      dockerEventsStream.on('end', () =>
        watcher.onDockerEventsStreamFailure(dockerEventsStream, 'end'),
      );
    }
  });
}

export async function processDockerEventPayloadOrchestration(
  watcher: DockerEventOrchestrationWatcher,
  dockerEventPayload: string,
  shouldTreatRecoverableErrorsAsPartial = false,
  streamGeneration?: number,
): Promise<boolean> {
  if (!isCurrentStreamGeneration(watcher, streamGeneration)) {
    return false;
  }
  const payloadTrimmed = dockerEventPayload.trim();
  if (payloadTrimmed === '') {
    return true;
  }
  try {
    const dockerEvent: unknown = JSON.parse(payloadTrimmed);
    if (streamGeneration === undefined) {
      await watcher.processDockerEvent(dockerEvent);
    } else {
      await watcher.processDockerEvent(dockerEvent, streamGeneration);
    }
    return true;
  } catch (e: unknown) {
    if (shouldTreatRecoverableErrorsAsPartial && watcher.isRecoverableDockerEventParseError(e)) {
      return false;
    }
    const errorMessage = getErrorMessageProperty(e);
    watcher.log.debug(`Unable to process Docker event (${errorMessage})`);
    return true;
  }
}

interface InspectWithLabels {
  Image?: string;
  Config?: { Labels?: Record<string, string> | null };
}

/**
 * The inspect payload with image-baked operator-only labels (update grants and
 * registry lookup labels) removed from Config.Labels, which Docker merges from
 * the image. The event path writes those labels onto the stored container, so
 * they need the same filtering as a full watch cycle.
 */
async function withOperatorAccessLabels(
  watcher: DockerEventOrchestrationWatcher,
  inspect: unknown,
): Promise<unknown> {
  const labels = (inspect as InspectWithLabels | undefined)?.Config?.Labels;
  if (!labels) {
    return inspect;
  }
  const payload = inspect as InspectWithLabels;
  const operatorLabels = await resolveOperatorAccessLabels(labels, payload.Image, {
    getImage: (imageRef) => watcher.dockerApi.getImage(imageRef),
    warn: (message) => watcher.log.warn(message),
  });
  if (operatorLabels === labels) {
    return inspect;
  }
  return { ...payload, Config: { ...payload.Config, Labels: operatorLabels } };
}

/**
 * True unless the event was replayed from a `since` reconnect and already
 * processed (the boundary event comes back because `since` is inclusive).
 */
function shouldProcessDockerEvent(
  watcher: DockerEventOrchestrationWatcher,
  dockerEvent: unknown,
): boolean {
  const timestamp = getDockerEventTimestamp(dockerEvent);
  const floor = getDockerEventStreamState(watcher).replayFloor;
  if (!timestamp || !floor) {
    return true;
  }
  const atOrBeforeFloor =
    floor.nano !== undefined && timestamp.nano !== undefined
      ? timestamp.nano <= floor.nano
      : timestamp.seconds < floor.seconds;
  return !atOrBeforeFloor;
}

/**
 * Tracks the newest daemon timestamp for the next reconnect's `since`. Called
 * only after an event was fully handled, so an event interrupted by a stream
 * drop stays above the recorded timestamp and is replayed.
 */
function recordDockerEventTimestamp(
  watcher: DockerEventOrchestrationWatcher,
  dockerEvent: unknown,
): void {
  const timestamp = getDockerEventTimestamp(dockerEvent);
  if (!timestamp) {
    return;
  }
  const state = getDockerEventStreamState(watcher);
  const last = state.lastEventTimestamp;
  const isNewer =
    !last ||
    (last.nano !== undefined && timestamp.nano !== undefined
      ? timestamp.nano > last.nano
      : timestamp.seconds >= last.seconds);
  if (isNewer) {
    state.lastEventTimestamp = timestamp;
  }
}

/**
 * The delay before the one re-inspect of a container whose docker event could not be read.
 * Long enough for a socket proxy blip to pass, short enough that the UI is not stale for long.
 */
const EVENT_INSPECT_RETRY_DELAY_MS = 5_000;

interface InspectRetry {
  isInspecting: boolean;
  /** A later event was applied while the retry's inspect was open, so its answer is old. */
  isOutdated: boolean;
  /** A later event's inspect failed while the retry's was open, which may predate it. */
  hasMissedEvent: boolean;
}

const pendingInspectRetries = new WeakMap<
  DockerEventOrchestrationWatcher,
  Map<string, InspectRetry>
>();

function outdateOpenInspectRetry(
  watcher: DockerEventOrchestrationWatcher,
  containerId: string,
): void {
  const retry = pendingInspectRetries.get(watcher)?.get(containerId);
  if (retry?.isInspecting) {
    retry.isOutdated = true;
  }
}

function buildDockerEventDependencies(
  watcher: DockerEventOrchestrationWatcher,
  isCurrent: () => boolean,
  onInspectUnavailable: (containerId: string, error: unknown) => void | Promise<void>,
): Parameters<typeof processDockerEventState>[1] {
  return {
    watchCronDebounced: async () => {
      if (isCurrent()) {
        await watcher.watchCronDebounced();
      }
    },
    ensureRemoteAuthHeaders: async () => {
      if (isCurrent()) {
        await watcher.ensureRemoteAuthHeaders();
      }
    },
    inspectContainer: async (containerId: string) => {
      const container = await watcher.dockerApi.getContainer(containerId);
      return withOperatorAccessLabels(watcher, await container.inspect());
    },
    getContainerFromStore: (containerId: string) =>
      isCurrent() ? storeContainer.getContainer(containerId) : undefined,
    updateContainerFromInspect: (containerFound: Container, containerInspect: unknown) => {
      if (isCurrent()) {
        watcher.updateContainerFromInspect(containerFound, containerInspect);
      }
    },
    onInspectUnavailable,
    debug: (message: string) => watcher.log.debug(message),
  };
}

/**
 * Re-run one event whose inspect failed. A burst of events for the same container shares the
 * retry, which stays pending until its inspect settles. It outlives the event stream, only a deregistered watcher drops it, because the
 * reconnect's `since` skips the event. A second failure falls back to the debounced refresh.
 */
function scheduleInspectRetry(
  watcher: DockerEventOrchestrationWatcher,
  dockerEvent: unknown,
  containerId: string,
): void {
  const pending = pendingInspectRetries.get(watcher) ?? new Map<string, InspectRetry>();
  pendingInspectRetries.set(watcher, pending);
  const existing = pending.get(containerId);
  if (existing) {
    existing.hasMissedEvent = existing.isInspecting;
    return;
  }
  const state: InspectRetry = { isInspecting: false, isOutdated: false, hasMissedEvent: false };
  pending.set(containerId, state);
  const isRegistered = () => !watcher.isWatcherDeregistered;
  const retry = async () => {
    if (!isRegistered()) {
      return;
    }
    state.isInspecting = true;
    const dependencies = buildDockerEventDependencies(watcher, isRegistered, async (id, error) => {
      watcher.log.warn(
        `Unable to inspect container id=[${id}] after a docker event (${getErrorMessage(error)}), refreshing the watcher instead`,
      );
      await watcher.watchCronDebounced?.();
    });
    await processDockerEventState(dockerEvent, {
      ...dependencies,
      updateContainerFromInspect: (containerFound, containerInspect) => {
        if (!state.isOutdated) {
          dependencies.updateContainerFromInspect(containerFound, containerInspect);
        }
      },
    });
    if (state.hasMissedEvent && isRegistered()) {
      await watcher.watchCronDebounced?.();
    }
  };
  setTimeout(() => {
    retry()
      .catch((error: unknown) => {
        watcher.log.debug(`Unable to retry a docker event (${getErrorMessage(error)})`);
      })
      .finally(() => pending.delete(containerId));
  }, EVENT_INSPECT_RETRY_DELAY_MS).unref?.();
}

export async function processDockerEventOrchestration(
  watcher: DockerEventOrchestrationWatcher,
  dockerEvent: unknown,
  streamGeneration?: number,
): Promise<void> {
  if (!isCurrentStreamGeneration(watcher, streamGeneration)) {
    return;
  }
  if (!shouldProcessDockerEvent(watcher, dockerEvent)) {
    return;
  }
  watcher.recordRecentDockerEvent(dockerEvent);
  const dependencies = buildDockerEventDependencies(
    watcher,
    () => isCurrentStreamGeneration(watcher, streamGeneration),
    (containerId) => scheduleInspectRetry(watcher, dockerEvent, containerId),
  );
  await processDockerEventState(dockerEvent, {
    ...dependencies,
    updateContainerFromInspect: (containerFound, containerInspect) => {
      outdateOpenInspectRetry(watcher, containerFound.id);
      dependencies.updateContainerFromInspect(containerFound, containerInspect);
    },
  });
  if (isCurrentStreamGeneration(watcher, streamGeneration)) {
    recordDockerEventTimestamp(watcher, dockerEvent);
  }
}

/**
 * Process a docker event chunk.
 */
export async function onDockerEventOrchestration(
  watcher: DockerEventOrchestrationWatcher,
  dockerEventChunk: unknown,
  maxBufferBytes: number,
  streamGeneration?: number,
): Promise<void> {
  watcher.ensureLogger();
  if (!isCurrentStreamGeneration(watcher, streamGeneration)) {
    return;
  }
  const splitPayloads = splitDockerEventChunk(watcher.dockerEventsBuffer, dockerEventChunk);
  if (!isCurrentStreamGeneration(watcher, streamGeneration)) {
    return;
  }
  watcher.dockerEventsBuffer = splitPayloads.buffer;

  for (const dockerEventPayload of splitPayloads.payloads) {
    if (streamGeneration === undefined) {
      await watcher.processDockerEventPayload(dockerEventPayload);
    } else {
      await watcher.processDockerEventPayload(dockerEventPayload, false, streamGeneration);
    }
    if (!isCurrentStreamGeneration(watcher, streamGeneration)) {
      return;
    }
  }

  if (Buffer.byteLength(watcher.dockerEventsBuffer, 'utf8') > maxBufferBytes) {
    watcher.scheduleDockerEventsReconnect(`buffer overflow (> ${maxBufferBytes} bytes)`);
    return;
  }

  if (shouldAttemptBufferedPayloadParse(watcher.dockerEventsBuffer)) {
    const processed =
      streamGeneration === undefined
        ? await watcher.processDockerEventPayload(watcher.dockerEventsBuffer.trim(), true)
        : await watcher.processDockerEventPayload(
            watcher.dockerEventsBuffer.trim(),
            true,
            streamGeneration,
          );
    if (!isCurrentStreamGeneration(watcher, streamGeneration)) {
      return;
    }
    if (processed) {
      watcher.dockerEventsBuffer = '';
    }
  }
}
