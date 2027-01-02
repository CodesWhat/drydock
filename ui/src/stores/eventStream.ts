import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { withBasePath } from '../utils/base-path';

export type SseBusEvent =
  | 'sse:connected'
  | 'self-update'
  | 'connection-lost'
  | 'container-changed'
  | 'container-added'
  | 'container-updated'
  | 'container-removed'
  | 'container-unhealthy'
  | 'container-state-alert'
  | 'resource-alert'
  | 'gpu-alert'
  | 'update-operation-changed'
  | 'update-applied'
  | 'update-failed'
  | 'batch-update-completed'
  | 'agent-status-changed'
  | 'scan-started'
  | 'scan-completed'
  | 'resync-required'
  | 'preferences-updated'
  | 'approval-created'
  | 'approval-decided'
  | 'approval-resolved';

export type EventStreamConnectionStatus = 'connecting' | 'open' | 'closed' | 'error';

export type OperationChangedPayload = {
  operationId?: string;
  containerName?: string;
  containerId?: string;
  newContainerId?: string;
  batchId?: string;
  queuePosition?: number;
  queueTotal?: number;
  status: string;
  phase?: string;
  updatedAt?: string;
  fromVersion?: string;
  toVersion?: string;
  lastError?: string;
  rollbackReason?: string;
};

export type ScanLifecyclePayload = {
  containerId?: string;
  status?: string;
  cycleId?: string;
  requestId?: string;
  completedCount?: number;
  scheduledCount?: number;
};

export type ContainerLifecycleChangedPayload = Record<string, unknown> & {
  id?: string;
  name?: string;
  replacementExpected?: boolean;
};

type SelfUpdateSsePayload = {
  opId?: string;
  requiresAck?: boolean;
  ackTimeoutMs?: number;
  startedAt?: string;
};

export type ResyncRequiredPayload = {
  reason: 'boot-mismatch' | 'buffer-evicted';
};

export type UpdateAppliedPayload = {
  operationId: string;
  containerId: string;
  newContainerId?: string;
  containerName: string;
  imageName?: string;
  previousDigest?: string | null;
  newDigest?: string | null;
  batchId?: string | null;
  /** Set when the operation was a dry run, which replaced no container. */
  phase?: 'dryrun';
  timestamp: string;
};

export type UpdateFailedPayload = {
  operationId: string;
  containerId: string;
  containerName: string;
  error: string;
  phase: string;
  batchId?: string | null;
  timestamp: string;
};

export type BatchUpdateCompletedPayload = {
  batchId: string;
  total: number;
  /** Includes the `staged` and `dryRun` operations. */
  succeeded: number;
  failed: number;
  staged?: number;
  dryRun?: number;
  durationMs: number;
  items: Array<{
    operationId: string;
    containerId: string;
    containerName: string;
    status: 'succeeded' | 'failed';
    phase?: 'staged' | 'dryrun';
  }>;
  timestamp: string;
};

type ConnectedSsePayload = {
  clientId?: string;
  clientToken?: string;
};

export type ApprovalEventPayload = {
  id: string;
  containerId: string;
  containerName: string;
  decision: string;
  pendingCount: number;
};

export interface EventStreamEvent {
  id?: string;
  event: SseBusEvent;
  payload?: unknown;
  receivedAt: number;
}

export interface SseEventBus {
  emit: (event: SseBusEvent, payload?: unknown) => void;
}

type EventStreamSubscriber = (payload: unknown, event: EventStreamEvent) => void;

export interface EventStreamSubscribeOptions {
  /**
   * Run after every default subscriber of the same event, whatever the
   * registration order. The operations store applies with this flag so view
   * subscribers (display hold, toasts, ghost-row pruning) still read the
   * pre-event operation state, as they did when the AppLayout relay ran them
   * ahead of the store.
   */
  last?: boolean;
}

const MAX_RECENT_EVENTS = 500;
const SSE_BASE_URL = '/api/v1/events/ui';

function getPositiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export interface FixedRingBuffer<T> {
  readonly size: number;
  push: (entry: T) => void;
  toArray: () => T[];
  clear: () => void;
}

export function createFixedRingBuffer<T>(capacity: number): FixedRingBuffer<T> {
  if (!Number.isSafeInteger(capacity) || capacity <= 0) {
    throw new RangeError('Ring buffer capacity must be a positive safe integer');
  }

  const entries = new Array<T | undefined>(capacity);
  let start = 0;
  let size = 0;

  return {
    get size() {
      return size;
    },
    push(entry: T) {
      if (size < capacity) {
        entries[(start + size) % capacity] = entry;
        size += 1;
        return;
      }

      entries[start] = entry;
      start = (start + 1) % capacity;
    },
    toArray() {
      const snapshot: T[] = [];
      for (let offset = 0; offset < size; offset += 1) {
        snapshot.push(entries[(start + offset) % capacity] as T);
      }
      return snapshot;
    },
    clear() {
      entries.fill(undefined);
      start = 0;
      size = 0;
    },
  };
}

export function createManagedEventSource(streamUrl: string): EventSource {
  return new EventSource(withBasePath(streamUrl));
}

export const useEventStreamStore = defineStore('eventStream', () => {
  const status = ref<EventStreamConnectionStatus>('closed');
  const lastEventId = ref<string | undefined>();
  const recentEventRing = createFixedRingBuffer<EventStreamEvent>(MAX_RECENT_EVENTS);
  const recentEventsVersion = ref(0);
  const recentEvents = computed(() => {
    void recentEventsVersion.value;
    return recentEventRing.toArray();
  });

  let eventSource: EventSource | undefined;
  let eventBus: SseEventBus | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let selfUpdateMode = false;
  let consecutiveErrors = 0;
  let serverClientId: string | undefined;
  let serverClientToken: string | undefined;
  const subscribers = new Map<SseBusEvent, Set<EventStreamSubscriber>>();
  const lastSubscribers = new Map<SseBusEvent, Set<EventStreamSubscriber>>();

  function emit(
    event: SseBusEvent,
    payload?: unknown,
    id?: string,
    emitUndefinedPayload = false,
  ): void {
    if (id) {
      lastEventId.value = id;
    }
    const entry: EventStreamEvent = {
      id,
      event,
      payload,
      receivedAt: Date.now(),
    };
    recentEventRing.push(entry);
    recentEventsVersion.value += 1;
    if (payload === undefined && !emitUndefinedPayload) {
      eventBus?.emit(event);
    } else {
      eventBus?.emit(event, payload);
    }
    for (const subscriber of subscribers.get(event) || []) {
      subscriber(payload, entry);
    }
    for (const subscriber of lastSubscribers.get(event) || []) {
      subscriber(payload, entry);
    }
  }

  function publish(event: SseBusEvent, payload?: unknown, id?: string): void {
    emit(event, payload, id, true);
  }

  function subscribe(
    event: SseBusEvent,
    subscriber: EventStreamSubscriber,
    options: EventStreamSubscribeOptions = {},
  ): () => void {
    const registry = options.last ? lastSubscribers : subscribers;
    const eventSubscribers = registry.get(event) || new Set<EventStreamSubscriber>();
    eventSubscribers.add(subscriber);
    registry.set(event, eventSubscribers);
    let active = true;
    return () => {
      if (!active) {
        return;
      }
      active = false;
      eventSubscribers.delete(subscriber);
      if (eventSubscribers.size === 0 && registry.get(event) === eventSubscribers) {
        registry.delete(event);
      }
    };
  }

  function connect(bus?: SseEventBus): void {
    eventBus = bus;
    doConnect();
  }

  function buildSseUrl(): string {
    const id = lastEventId.value;
    if (!id) {
      return SSE_BASE_URL;
    }
    return `${SSE_BASE_URL}?last-event-id=${encodeURIComponent(id)}`;
  }

  function doConnect(): void {
    closeSource();
    status.value = 'connecting';
    eventSource = createManagedEventSource(buildSseUrl());
    registerEventSourceListeners(eventSource);
  }

  function clearReconnectTimer(): void {
    if (!reconnectTimer) {
      return;
    }
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }

  function registerEventSourceListeners(source: EventSource): void {
    source.addEventListener('dd:connected', (event: MessageEvent) => {
      const connectedPayload = parseConnectedPayload(event?.data);
      serverClientId = connectedPayload.clientId;
      serverClientToken = connectedPayload.clientToken;
      clearReconnectTimer();
      consecutiveErrors = 0;
      status.value = 'open';
      emit('sse:connected', undefined, event?.lastEventId || undefined);
    });

    source.addEventListener('dd:self-update', (event: MessageEvent) => {
      const payload = parseSelfUpdatePayload(event?.data);
      selfUpdateMode = true;
      emit('self-update', payload, event?.lastEventId || undefined);
      // The browser's native EventSource retry must not outlive self-update mode.
      // A successful reconnect to the new server would fire dd:connected, clear the overlay
      // early, and leave the SPA on stale pre-update assets.  AppLayout's status-poll
      // followed by a hard reload is the only valid recovery path during a self-update.
      if (payload.opId) {
        // Give the ack POST a chance to complete before closing — the server validates the
        // ack against its active-client registry, and closing the SSE connection first would
        // deregister the client and force the server to sit out the full ack timeout.
        acknowledgeSelfUpdate(payload.opId, event?.lastEventId || undefined).finally(() => {
          closeSource();
          status.value = 'closed';
        });
      } else {
        closeSource();
        status.value = 'closed';
      }
    });

    source.addEventListener('dd:scan-started', (event: MessageEvent) => {
      emit('scan-started', parseScanLifecyclePayload(event?.data), event?.lastEventId || undefined);
    });

    source.addEventListener('dd:scan-completed', (event: MessageEvent) => {
      emit(
        'scan-completed',
        parseScanLifecyclePayload(event?.data),
        event?.lastEventId || undefined,
      );
    });

    source.addEventListener('dd:container-added', (event) => {
      const payload = parseContainerLifecyclePayload(event);
      emit('container-added', payload, (event as MessageEvent)?.lastEventId || undefined, true);
      emit('container-changed', payload, (event as MessageEvent)?.lastEventId || undefined, true);
    });

    source.addEventListener('dd:container-updated', (event) => {
      const payload = parseContainerLifecyclePayload(event);
      emit('container-updated', payload, (event as MessageEvent)?.lastEventId || undefined, true);
      emit('container-changed', payload, (event as MessageEvent)?.lastEventId || undefined, true);
    });

    source.addEventListener('dd:container-removed', (event) => {
      const payload = parseContainerLifecyclePayload(event);
      emit('container-removed', payload, (event as MessageEvent)?.lastEventId || undefined, true);
      emit('container-changed', payload, (event as MessageEvent)?.lastEventId || undefined, true);
    });

    source.addEventListener('dd:container-unhealthy', (event: MessageEvent) => {
      if (event?.lastEventId && event.lastEventId === lastEventId.value) {
        return;
      }
      emit(
        'container-unhealthy',
        parseJsonPayload(event?.data),
        event?.lastEventId || undefined,
        true,
      );
    });

    source.addEventListener('dd:container-state-alert', (event: MessageEvent) => {
      if (event?.lastEventId && event.lastEventId === lastEventId.value) {
        return;
      }
      emit(
        'container-state-alert',
        parseJsonPayload(event?.data),
        event?.lastEventId || undefined,
        true,
      );
    });

    source.addEventListener('dd:resource-alert', (event: MessageEvent) => {
      emit('resource-alert', undefined, event?.lastEventId || undefined);
    });
    source.addEventListener('dd:gpu-alert', (event: MessageEvent) => {
      emit('gpu-alert', undefined, event?.lastEventId || undefined);
    });

    source.addEventListener('dd:update-operation-changed', (event) => {
      emit(
        'update-operation-changed',
        parseOperationPayload(event),
        (event as MessageEvent)?.lastEventId || undefined,
        true,
      );
    });

    source.addEventListener('dd:agent-connected', (event) => {
      emit('agent-status-changed', undefined, (event as MessageEvent)?.lastEventId || undefined);
    });

    source.addEventListener('dd:agent-disconnected', (event) => {
      emit('agent-status-changed', undefined, (event as MessageEvent)?.lastEventId || undefined);
    });

    source.addEventListener('dd:agent-stats-changed', (event) => {
      emit('agent-status-changed', undefined, (event as MessageEvent)?.lastEventId || undefined);
    });

    source.addEventListener('dd:resync-required', (event: MessageEvent) => {
      emit(
        'resync-required',
        parseResyncRequiredPayload(event?.data),
        event?.lastEventId || undefined,
      );
    });

    source.addEventListener('dd:update-applied', (event: MessageEvent) => {
      emit('update-applied', parseJsonPayload(event?.data), event?.lastEventId || undefined, true);
    });

    source.addEventListener('dd:update-failed', (event: MessageEvent) => {
      emit('update-failed', parseJsonPayload(event?.data), event?.lastEventId || undefined, true);
    });

    source.addEventListener('dd:batch-update-completed', (event: MessageEvent) => {
      emit(
        'batch-update-completed',
        parseJsonPayload(event?.data),
        event?.lastEventId || undefined,
        true,
      );
    });

    source.addEventListener('dd:preferences-updated', (event: MessageEvent) => {
      emit(
        'preferences-updated',
        parseJsonPayload(event?.data),
        event?.lastEventId || undefined,
        true,
      );
    });

    source.addEventListener('dd:approval-created', (event: MessageEvent) => {
      emit(
        'approval-created',
        parseApprovalEventPayload(event?.data),
        event?.lastEventId || undefined,
        true,
      );
    });

    source.addEventListener('dd:approval-decided', (event: MessageEvent) => {
      emit(
        'approval-decided',
        parseApprovalEventPayload(event?.data),
        event?.lastEventId || undefined,
        true,
      );
    });

    source.addEventListener('dd:approval-resolved', (event: MessageEvent) => {
      emit(
        'approval-resolved',
        parseApprovalEventPayload(event?.data),
        event?.lastEventId || undefined,
        true,
      );
    });

    source.onerror = (): void => {
      consecutiveErrors++;
      status.value = 'error';
      if (selfUpdateMode) {
        emit('connection-lost');
      } else if (consecutiveErrors >= 2) {
        emit('connection-lost');
        scheduleReconnect();
      } else {
        scheduleReconnect();
      }
    };
  }

  function computeReconnectDelayMs(): number {
    const cappedMs = Math.min(30000, 1000 * 2 ** consecutiveErrors);
    return cappedMs * (0.5 + Math.random() / 2);
  }

  function scheduleReconnect(): void {
    clearReconnectTimer();
    const delayMs = computeReconnectDelayMs();
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      doConnect();
    }, delayMs);
  }

  function parseOperationPayload(event: Event): OperationChangedPayload | undefined {
    const rawData = (event as MessageEvent)?.data;
    if (!rawData || typeof rawData !== 'string') {
      return undefined;
    }
    try {
      const parsed = JSON.parse(rawData);
      if (!parsed || typeof parsed !== 'object') {
        return undefined;
      }
      const p = parsed as Record<string, unknown>;
      if (typeof p.status !== 'string') {
        return undefined;
      }
      return {
        operationId: typeof p.operationId === 'string' ? p.operationId : undefined,
        containerName: typeof p.containerName === 'string' ? p.containerName : undefined,
        containerId: typeof p.containerId === 'string' ? p.containerId : undefined,
        newContainerId: typeof p.newContainerId === 'string' ? p.newContainerId : undefined,
        batchId: typeof p.batchId === 'string' ? p.batchId : undefined,
        queuePosition: getPositiveInteger(p.queuePosition),
        queueTotal: getPositiveInteger(p.queueTotal),
        status: p.status,
        phase: typeof p.phase === 'string' ? p.phase : undefined,
        lastError: typeof p.lastError === 'string' ? p.lastError : undefined,
        rollbackReason: typeof p.rollbackReason === 'string' ? p.rollbackReason : undefined,
      };
    } catch {
      return undefined;
    }
  }

  function parseContainerLifecyclePayload(
    event: Event,
  ): ContainerLifecycleChangedPayload | undefined {
    const rawData = (event as MessageEvent)?.data;
    if (!rawData || typeof rawData !== 'string') {
      return undefined;
    }
    try {
      const parsed = JSON.parse(rawData);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return undefined;
      }
      return parsed as ContainerLifecycleChangedPayload;
    } catch {
      return undefined;
    }
  }

  function parseSelfUpdatePayload(rawData: unknown): SelfUpdateSsePayload {
    if (!rawData || typeof rawData !== 'string') {
      return {};
    }
    try {
      const parsed = JSON.parse(rawData);
      if (!parsed || typeof parsed !== 'object') {
        return {};
      }
      return parsed as SelfUpdateSsePayload;
    } catch {
      return {};
    }
  }

  function parseConnectedPayload(rawData: unknown): ConnectedSsePayload {
    if (!rawData || typeof rawData !== 'string') {
      return {};
    }
    try {
      const parsed = JSON.parse(rawData);
      if (!parsed || typeof parsed !== 'object') {
        return {};
      }
      const clientId = typeof parsed.clientId === 'string' ? parsed.clientId : undefined;
      const clientToken = typeof parsed.clientToken === 'string' ? parsed.clientToken : undefined;
      return { clientId, clientToken };
    } catch {
      return {};
    }
  }

  function parseScanLifecyclePayload(rawData: unknown): ScanLifecyclePayload {
    if (!rawData || typeof rawData !== 'string') {
      return {};
    }
    try {
      const parsed = JSON.parse(rawData);
      if (!parsed || typeof parsed !== 'object') {
        return {};
      }
      const p = parsed as Record<string, unknown>;
      return {
        containerId: typeof p.containerId === 'string' ? p.containerId : undefined,
        status: typeof p.status === 'string' ? p.status : undefined,
        cycleId: typeof p.cycleId === 'string' ? p.cycleId : undefined,
        requestId: typeof p.requestId === 'string' ? p.requestId : undefined,
        completedCount: typeof p.completedCount === 'number' ? p.completedCount : undefined,
        scheduledCount: typeof p.scheduledCount === 'number' ? p.scheduledCount : undefined,
      };
    } catch {
      return {};
    }
  }

  function parseApprovalEventPayload(rawData: unknown): ApprovalEventPayload | undefined {
    if (!rawData || typeof rawData !== 'string') {
      return undefined;
    }
    try {
      const parsed = JSON.parse(rawData);
      if (!parsed || typeof parsed !== 'object') {
        return undefined;
      }
      const p = parsed as Record<string, unknown>;
      if (
        typeof p.id !== 'string' ||
        typeof p.containerId !== 'string' ||
        typeof p.containerName !== 'string' ||
        typeof p.decision !== 'string' ||
        typeof p.pendingCount !== 'number'
      ) {
        return undefined;
      }
      return {
        id: p.id,
        containerId: p.containerId,
        containerName: p.containerName,
        decision: p.decision,
        pendingCount: p.pendingCount,
      };
    } catch {
      return undefined;
    }
  }

  function parseJsonPayload(rawData: unknown): Record<string, unknown> | undefined {
    if (!rawData || typeof rawData !== 'string') {
      return undefined;
    }
    try {
      const parsed = JSON.parse(rawData);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return undefined;
      }
      return parsed as Record<string, unknown>;
    } catch {
      return undefined;
    }
  }

  function parseResyncRequiredPayload(rawData: unknown): ResyncRequiredPayload {
    if (!rawData || typeof rawData !== 'string') {
      return { reason: 'boot-mismatch' };
    }
    try {
      const parsed = JSON.parse(rawData);
      if (!parsed || typeof parsed !== 'object') {
        return { reason: 'boot-mismatch' };
      }
      const reason = (parsed as Record<string, unknown>).reason;
      if (reason === 'boot-mismatch' || reason === 'buffer-evicted') {
        return { reason };
      }
      return { reason: 'boot-mismatch' };
    } catch {
      return { reason: 'boot-mismatch' };
    }
  }

  async function acknowledgeSelfUpdate(opId: string, lastEventId?: string): Promise<void> {
    if (!serverClientId || !serverClientToken) {
      return;
    }
    try {
      const payload: Record<string, string> = {
        clientId: serverClientId,
        clientToken: serverClientToken,
      };
      if (lastEventId) {
        payload.lastEventId = lastEventId;
      }
      await fetch(`/api/v1/events/ui/self-update/${encodeURIComponent(opId)}/ack`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
    } catch {
      // Best effort ack; no-op when connection is unstable.
    }
  }

  function closeSource(): void {
    if (eventSource) {
      eventSource.close();
      eventSource = undefined;
    }
  }

  function disconnect(): void {
    clearReconnectTimer();
    closeSource();
    eventBus = undefined;
    selfUpdateMode = false;
    consecutiveErrors = 0;
    serverClientId = undefined;
    serverClientToken = undefined;
    status.value = 'closed';
  }

  return {
    status,
    lastEventId,
    recentEvents,
    connect,
    disconnect,
    publish,
    subscribe,
  };
});
