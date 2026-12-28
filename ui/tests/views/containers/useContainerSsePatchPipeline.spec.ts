import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { computed, defineComponent, type Ref, ref } from 'vue';
import { i18n } from '@/boot/i18n';
import {
  OPERATION_DISPLAY_HOLD_MS,
  useOperationDisplayHold,
} from '@/composables/useOperationDisplayHold';
import { type SseBusEvent, useEventStreamStore } from '@/stores/eventStream';
import { useOperationStore } from '@/stores/operations';
import type { Container, ContainerUpdateOperation } from '@/types/container';
import { useContainerSsePatchPipeline } from '@/views/containers/useContainerSsePatchPipeline';

const { mockMapApiContainer } = vi.hoisted(() => ({
  mockMapApiContainer: vi.fn((raw: unknown) => raw),
}));

vi.mock('@/utils/container-mapper', () => ({
  mapApiContainer: mockMapApiContainer,
}));

function publishSse(event: SseBusEvent, payload?: unknown) {
  useEventStreamStore().publish(event, payload);
}

function makeOperation(
  overrides: Partial<ContainerUpdateOperation> = {},
): ContainerUpdateOperation {
  return {
    id: 'op-1',
    status: 'in-progress',
    phase: 'pulling',
    updatedAt: '2026-05-02T12:00:00.000Z',
    ...overrides,
  };
}

function makeContainer(overrides: Partial<Container> = {}): Container {
  return {
    id: 'c1',
    name: 'nginx',
    image: 'nginx',
    currentTag: '1.0.0',
    status: 'running',
    updateKind: 'minor',
    ...overrides,
  } as Container;
}

function mountPipeline(args: { containers: Ref<Container[]> }) {
  const loadContainers = vi.fn().mockResolvedValue(undefined);
  const loadDetailSecurityData = vi.fn().mockResolvedValue(undefined);
  const reconcileHoldsAgainstContainers = vi.fn();
  const schedulePostTerminalReload = vi.fn();
  const containerIdMap = ref<Record<string, string>>({ c1: 'c1', nginx: 'c1' });
  const containerMetaMap = ref<Record<string, unknown>>({});
  let pipeline: ReturnType<typeof useContainerSsePatchPipeline>;

  const wrapper = mount(
    defineComponent({
      setup() {
        pipeline = useContainerSsePatchPipeline({
          containers: args.containers,
          containerIdMap,
          containerMetaMap,
          selectedContainerId: ref(undefined),
          loadContainers,
          loadDetailSecurityData,
          reconcileHoldsAgainstContainers,
          schedulePostTerminalReload,
        });
        return {};
      },
      template: '<div />',
    }),
  );

  return {
    wrapper,
    schedulePostTerminalReload,
    pipeline: pipeline!,
    containerIdMap,
    containerMetaMap,
  };
}

describe('useContainerSsePatchPipeline terminal lifecycle handling', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useFakeTimers();
    mockMapApiContainer.mockReset();
    mockMapApiContainer.mockImplementation((raw: unknown) => raw);
    useOperationDisplayHold().clearAllOperationDisplayHolds();
  });

  afterEach(() => {
    useOperationDisplayHold().clearAllOperationDisplayHolds();
    vi.useRealTimers();
    i18n.global.locale.value = 'en';
  });

  it.each(['fr', 'ar'] as const)(
    'keeps the row failure reason translated in %s',
    async (locale) => {
      i18n.global.locale.value = locale;
      const containers = ref([makeContainer()]);
      const { wrapper } = mountPipeline({ containers });
      try {
        publishSse('update-failed', {
          containerId: 'c1',
          containerName: 'nginx',
          operationId: 'op-localized',
          rollbackReason: 'health-gate-failed',
          batchId: null,
        });
        await flushPromises();
        expect(containers.value[0]?.lastUpdateFailureReason).toBe(
          i18n.global.t('containerComponents.backups.operationValues.health-gate-failed'),
        );
      } finally {
        wrapper.unmount();
      }
    },
  );

  it('releases the display hold on terminal applied event', async () => {
    const activeOperation = makeOperation();
    const containers = ref([makeContainer({})]);
    const hold = useOperationDisplayHold();
    hold.holdOperationDisplay({
      operationId: activeOperation.id,
      operation: activeOperation,
      containerId: 'c1',
      containerName: 'nginx',
    });
    const { wrapper, schedulePostTerminalReload } = mountPipeline({ containers });

    publishSse('update-applied', {
      operationId: activeOperation.id,
      containerId: 'c1',
      containerName: 'nginx',
      batchId: null,
      timestamp: '2026-05-02T12:01:00.000Z',
    });
    await flushPromises();

    expect(hold.heldOperations.value.has(activeOperation.id)).toBe(true);

    await vi.advanceTimersByTimeAsync(OPERATION_DISPLAY_HOLD_MS);
    await flushPromises();

    expect(hold.heldOperations.value.has(activeOperation.id)).toBe(false);
    expect(schedulePostTerminalReload).toHaveBeenCalledTimes(1);

    wrapper.unmount();
  });

  it('still releases the hold and schedules reload for a terminal update-applied that arrives 60s after the operation-change event', async () => {
    // Regression coverage for the "fail-safe completion toast" scenario that
    // used to live in the deleted ContainersView.spec.ts. Agent-relay paths
    // can deliver update-applied well after the operation already
    // transitioned via update-operation-changed. The hold must still
    // release and the post-terminal reload must still fire, regardless of how
    // long the gap is.
    const activeOperation = makeOperation({ id: 'op-late-applied' });
    const containers = ref([makeContainer({})]);
    const hold = useOperationDisplayHold();
    hold.holdOperationDisplay({
      operationId: activeOperation.id,
      operation: activeOperation,
      containerId: 'c1',
      containerName: 'nginx',
    });
    const { wrapper, schedulePostTerminalReload } = mountPipeline({ containers });

    // First the operation-change SSE marks the operation in-progress.
    publishSse('update-operation-changed', {
      operationId: activeOperation.id,
      containerId: 'c1',
      containerName: 'nginx',
      status: 'in-progress',
      phase: 'new-started',
    });
    await flushPromises();
    expect(hold.heldOperations.value.has(activeOperation.id)).toBe(true);

    // 60 seconds later — far past any plausible debounce window — the
    // update-applied finally arrives via the agent relay.
    await vi.advanceTimersByTimeAsync(60_000);

    publishSse('update-applied', {
      operationId: activeOperation.id,
      containerId: 'c1',
      containerName: 'nginx',
      batchId: null,
      timestamp: '2026-05-02T12:01:00.000Z',
    });
    await flushPromises();

    // The hold releases after the standard hold window; the post-terminal reload is scheduled.
    await vi.advanceTimersByTimeAsync(OPERATION_DISPLAY_HOLD_MS);
    await flushPromises();
    expect(hold.heldOperations.value.has(activeOperation.id)).toBe(false);
    expect(schedulePostTerminalReload).toHaveBeenCalledTimes(1);

    wrapper.unmount();
  });

  it('keeps the hold pinned until the settle delay elapses, even after a later terminal operation-change event', async () => {
    const activeOperation = makeOperation({ id: 'op-race' });
    const containers = ref([makeContainer({})]);
    const hold = useOperationDisplayHold();
    hold.holdOperationDisplay({
      operationId: activeOperation.id,
      operation: activeOperation,
      containerId: 'c1',
      containerName: 'nginx',
    });
    const { wrapper } = mountPipeline({ containers });

    publishSse('update-applied', {
      operationId: activeOperation.id,
      containerId: 'c1',
      containerName: 'nginx',
      batchId: null,
      timestamp: '2026-05-02T12:01:00.000Z',
    });
    await flushPromises();

    await vi.advanceTimersByTimeAsync(500);
    publishSse('update-operation-changed', {
      operationId: activeOperation.id,
      containerId: 'c1',
      containerName: 'nginx',
      status: 'succeeded',
      phase: 'succeeded',
    });
    await flushPromises();

    await vi.advanceTimersByTimeAsync(OPERATION_DISPLAY_HOLD_MS - 500);
    expect(hold.heldOperations.value.has(activeOperation.id)).toBe(true);

    await vi.advanceTimersByTimeAsync(500);
    await flushPromises();

    expect(hold.heldOperations.value.has(activeOperation.id)).toBe(false);

    wrapper.unmount();
  });

  it('ignores malformed update-applied and update-failed lifecycle details', async () => {
    const containers = ref([makeContainer()]);
    const { wrapper, schedulePostTerminalReload } = mountPipeline({ containers });

    publishSse('update-applied', 'not-an-object');
    publishSse('update-failed', 'not-an-object');
    await flushPromises();
    await vi.advanceTimersByTimeAsync(OPERATION_DISPLAY_HOLD_MS);

    expect(schedulePostTerminalReload).not.toHaveBeenCalled();

    wrapper.unmount();
  });

  it('releases multiple matching holds when one lifecycle event resolves them all', async () => {
    const oldOperation = makeOperation({ id: 'op-old' });
    const newOperation = makeOperation({ id: 'op-new' });
    const containers = ref([
      makeContainer({
        id: 'old-c1',
        name: 'nginx-old',
      }),
      makeContainer({
        id: 'new-c1',
        name: 'nginx-new',
      }),
    ]);
    const hold = useOperationDisplayHold();
    hold.holdOperationDisplay({
      operationId: oldOperation.id,
      operation: oldOperation,
      containerId: 'old-c1',
      containerName: 'nginx-old',
    });
    hold.holdOperationDisplay({
      operationId: newOperation.id,
      operation: newOperation,
      containerId: 'new-c1',
      containerName: 'nginx-new',
    });
    const { wrapper } = mountPipeline({ containers });

    publishSse('update-applied', {
      operationId: 'op-terminal-not-held',
      containerId: 'old-c1',
      newContainerId: 'new-c1',
      containerName: 'nginx',
      batchId: null,
      timestamp: '2026-05-02T12:01:00.000Z',
    });
    await flushPromises();

    await vi.advanceTimersByTimeAsync(OPERATION_DISPLAY_HOLD_MS);
    await flushPromises();

    expect(hold.heldOperations.value.has(oldOperation.id)).toBe(false);
    expect(hold.heldOperations.value.has(newOperation.id)).toBe(false);

    wrapper.unmount();
  });

  it('updates index entries after removing a leading row', async () => {
    const containers = ref([
      makeContainer({ id: 'c1', name: 'one' }),
      makeContainer({ id: 'c2', name: 'two' }),
      makeContainer({ id: 'c3', name: 'three' }),
    ]);
    const { wrapper } = mountPipeline({ containers });

    globalThis.dispatchEvent(
      new CustomEvent('dd:sse-container-removed', {
        detail: { id: 'c3', name: 'three' },
      }),
    );
    await flushPromises();

    expect(containers.value.map((container) => container.id)).toEqual(['c1', 'c2']);

    mockMapApiContainer.mockReturnValueOnce(
      makeContainer({ id: 'c2', name: 'two', currentTag: '2.0.0' }),
    );
    globalThis.dispatchEvent(
      new CustomEvent('dd:sse-container-updated', {
        detail: { id: 'c2', name: 'two' },
      }),
    );
    await flushPromises();

    expect(containers.value.map((container) => container.currentTag)).toEqual(['1.0.0', '2.0.0']);

    globalThis.dispatchEvent(
      new CustomEvent('dd:sse-container-removed', {
        detail: { id: 'c1', name: 'one' },
      }),
    );
    await flushPromises();

    expect(containers.value.map((container) => container.id)).toEqual(['c2']);

    mockMapApiContainer.mockReturnValueOnce(
      makeContainer({ id: 'c2', name: 'two', currentTag: '2.1.0' }),
    );
    globalThis.dispatchEvent(
      new CustomEvent('dd:sse-container-updated', {
        detail: { id: 'c2', name: 'two' },
      }),
    );
    await flushPromises();

    expect(containers.value).toHaveLength(1);
    expect(containers.value[0]!.currentTag).toBe('2.1.0');

    wrapper.unmount();
  });

  it('updates index entries after removing before an idless row', async () => {
    const containers = ref([
      makeContainer({ id: 'c1', name: 'one' }),
      makeContainer({ id: '', name: 'idless' }),
      makeContainer({ id: 'c3', name: 'three' }),
    ]);
    const { wrapper } = mountPipeline({ containers });

    globalThis.dispatchEvent(
      new CustomEvent('dd:sse-container-removed', {
        detail: { id: 'c1', name: 'one' },
      }),
    );
    await flushPromises();

    expect(containers.value.map((container) => container.id)).toEqual(['', 'c3']);

    mockMapApiContainer.mockReturnValueOnce(
      makeContainer({ id: 'c3', name: 'three', currentTag: '3.1.0' }),
    );
    globalThis.dispatchEvent(
      new CustomEvent('dd:sse-container-updated', {
        detail: { id: 'c3', name: 'three' },
      }),
    );
    await flushPromises();

    expect(containers.value).toHaveLength(2);
    expect(containers.value[1]!.currentTag).toBe('3.1.0');

    wrapper.unmount();
  });

  it('ignores removal events that only name an unmapped container', async () => {
    const containers = ref([makeContainer({ id: 'c1', name: 'one' })]);
    const { wrapper } = mountPipeline({ containers });

    globalThis.dispatchEvent(
      new CustomEvent('dd:sse-container-removed', {
        detail: { name: 'not-indexed' },
      }),
    );
    await flushPromises();

    expect(containers.value.map((container) => container.id)).toEqual(['c1']);

    wrapper.unmount();
  });

  it('resolves name-only patches through the lookup map', async () => {
    const containers = ref([makeContainer({ id: 'c1', name: 'nginx', currentTag: '1.0.0' })]);
    const { wrapper } = mountPipeline({ containers });
    mockMapApiContainer.mockReturnValueOnce(
      makeContainer({ id: 'c1', name: 'nginx', currentTag: '1.1.0' }),
    );

    globalThis.dispatchEvent(
      new CustomEvent('dd:sse-container-updated', {
        detail: { name: 'nginx' },
      }),
    );
    await flushPromises();

    expect(containers.value).toHaveLength(1);
    expect(containers.value[0]!.currentTag).toBe('1.1.0');

    wrapper.unmount();
  });

  it('does not index a mapped container with an empty id', async () => {
    const containers = ref<Container[]>([]);
    const { wrapper } = mountPipeline({ containers });
    mockMapApiContainer.mockReturnValueOnce(makeContainer({ id: '', name: 'idless' }));

    globalThis.dispatchEvent(
      new CustomEvent('dd:sse-container-added', {
        detail: { id: 'raw-idless', name: 'idless' },
      }),
    );
    await flushPromises();

    expect(containers.value).toHaveLength(1);
    expect(containers.value[0]!.id).toBe('');

    wrapper.unmount();
  });

  it('re-indexes a row whose canonical id changes in an update patch', async () => {
    const containers = ref([
      makeContainer({ id: 'c1', name: 'nginx' }),
      makeContainer({ id: 'c2', name: 'redis' }),
    ]);
    const { wrapper } = mountPipeline({ containers });

    mockMapApiContainer.mockReturnValueOnce(
      makeContainer({ id: 'c1-new', name: 'nginx', currentTag: '2.0.0' }),
    );
    globalThis.dispatchEvent(
      new CustomEvent('dd:sse-container-updated', { detail: { id: 'c1', name: 'nginx' } }),
    );
    await flushPromises();

    expect(containers.value.map((container) => container.id)).toEqual(['c1-new', 'c2']);

    mockMapApiContainer.mockReturnValueOnce(
      makeContainer({ id: 'c1-new', name: 'nginx', currentTag: '2.1.0' }),
    );
    globalThis.dispatchEvent(
      new CustomEvent('dd:sse-container-updated', { detail: { id: 'c1-new', name: 'nginx' } }),
    );
    await flushPromises();

    expect(containers.value).toHaveLength(2);
    expect(containers.value[0]!.currentTag).toBe('2.1.0');

    wrapper.unmount();
  });

  it('drops the stale index entry when an update patch moves a row onto another row id', async () => {
    const containers = ref([
      makeContainer({ id: 'c1', name: 'nginx' }),
      makeContainer({ id: 'c2', name: 'redis' }),
    ]);
    const { wrapper } = mountPipeline({ containers });

    mockMapApiContainer.mockReturnValueOnce(
      makeContainer({ id: 'c2', name: 'nginx', currentTag: '3.0.0' }),
    );
    globalThis.dispatchEvent(
      new CustomEvent('dd:sse-container-updated', { detail: { id: 'c1', name: 'nginx' } }),
    );
    await flushPromises();

    expect(containers.value.map((container) => container.id)).toEqual(['c2', 'c2']);
    expect(containers.value[0]!.currentTag).toBe('3.0.0');

    wrapper.unmount();
  });

  it('indexes display names and falls back to name when displayName is blank', async () => {
    const containers = ref<Container[]>([]);
    const { wrapper, containerIdMap } = mountPipeline({ containers });
    mockMapApiContainer
      .mockReturnValueOnce(makeContainer({ id: 'display-c1', name: 'display-row' }))
      .mockReturnValueOnce(makeContainer({ id: 'fallback-c1', name: 'fallback-row' }));

    globalThis.dispatchEvent(
      new CustomEvent('dd:sse-container-added', {
        detail: { id: 'display-c1', name: 'raw-name', displayName: 'Display Name' },
      }),
    );
    await flushPromises();

    globalThis.dispatchEvent(
      new CustomEvent('dd:sse-container-added', {
        detail: { id: 'fallback-c1', name: 'fallback-name', displayName: '   ' },
      }),
    );
    await flushPromises();

    expect(containerIdMap.value['Display Name']).toBe('display-c1');
    expect(containerIdMap.value['fallback-name']).toBe('fallback-c1');

    wrapper.unmount();
  });

  it('schedules a post-terminal reload for non-batch update-applied events with no operationId', async () => {
    const containers = ref([makeContainer()]);
    const { wrapper, schedulePostTerminalReload } = mountPipeline({ containers });

    publishSse('update-applied', {
      containerId: 'c1',
      containerName: 'nginx',
      batchId: null,
      // operationId intentionally omitted
    });
    await flushPromises();

    expect(schedulePostTerminalReload).toHaveBeenCalledTimes(1);

    wrapper.unmount();
  });

  it('schedules a post-terminal reload for update-applied events with batchId set', async () => {
    const containers = ref([makeContainer()]);
    const { wrapper, schedulePostTerminalReload } = mountPipeline({ containers });

    publishSse('update-applied', {
      containerId: 'c1',
      containerName: 'nginx',
      operationId: 'op-batch',
      batchId: 'batch-1',
    });
    await flushPromises();

    expect(schedulePostTerminalReload).toHaveBeenCalledTimes(1);

    wrapper.unmount();
  });

  it('schedules a post-terminal reload on update-failed for non-batch events', async () => {
    const containers = ref([makeContainer()]);
    const { wrapper, schedulePostTerminalReload } = mountPipeline({ containers });

    publishSse('update-failed', {
      containerId: 'c1',
      containerName: 'nginx',
      operationId: 'op-fail',
      error: 'docker pull failed',
      batchId: null,
    });
    await flushPromises();

    expect(schedulePostTerminalReload).toHaveBeenCalledTimes(1);

    wrapper.unmount();
  });

  it('ignores update-applied with no payload', async () => {
    const containers = ref([makeContainer()]);
    const { wrapper, schedulePostTerminalReload } = mountPipeline({ containers });

    publishSse('update-applied');
    await flushPromises();

    expect(schedulePostTerminalReload).not.toHaveBeenCalled();

    wrapper.unmount();
  });

  it('ignores update-failed with no payload', async () => {
    const containers = ref([makeContainer()]);
    const { wrapper, schedulePostTerminalReload } = mountPipeline({ containers });

    publishSse('update-failed');
    await flushPromises();

    expect(schedulePostTerminalReload).not.toHaveBeenCalled();

    wrapper.unmount();
  });

  it('records lastUpdateFailureReason on rolled-back terminal events that are not cancellations', async () => {
    const containers = ref([
      makeContainer({
        lastUpdateFailureReason: undefined,
        lastUpdateFailureAt: undefined,
      } as Partial<Container>),
    ]);
    const { wrapper } = mountPipeline({ containers });

    publishSse('update-failed', {
      containerId: 'c1',
      containerName: 'nginx',
      operationId: 'op-rb',
      error: 'health-check failed',
      rollbackReason: 'health-check',
      batchId: null,
    });
    await flushPromises();

    expect((containers.value[0] as Container).lastUpdateFailureReason).toBeDefined();
    expect((containers.value[0] as Container).lastUpdateFailureAt).toEqual(expect.any(Number));

    wrapper.unmount();
  });

  it('does not record lastUpdateFailureReason when the operation was cancelled', async () => {
    const containers = ref([
      makeContainer({
        lastUpdateFailureReason: undefined,
        lastUpdateFailureAt: undefined,
      } as Partial<Container>),
    ]);
    const { wrapper } = mountPipeline({ containers });

    publishSse('update-failed', {
      containerId: 'c1',
      containerName: 'nginx',
      operationId: 'op-cancel',
      error: 'Cancelled by operator',
      rollbackReason: 'cancelled',
      batchId: null,
    });
    await flushPromises();

    expect((containers.value[0] as Container).lastUpdateFailureReason).toBeUndefined();
    expect((containers.value[0] as Container).lastUpdateFailureAt).toBeUndefined();

    wrapper.unmount();
  });

  it('resolves the target container by newContainerId when containerId is absent', async () => {
    const containers = ref([makeContainer({ id: 'c-new' })]);
    const { wrapper, schedulePostTerminalReload } = mountPipeline({ containers });

    publishSse('update-applied', {
      newContainerId: 'c-new',
      containerName: 'nginx',
      operationId: 'op-new-id',
      batchId: null,
    });
    await flushPromises();

    expect(schedulePostTerminalReload).toHaveBeenCalledTimes(1);

    wrapper.unmount();
  });

  it('resolves the target container by containerName when no ids are present', async () => {
    const containers = ref([makeContainer({ id: 'c-rename', name: 'redis' })]);
    const { wrapper, schedulePostTerminalReload } = mountPipeline({ containers });

    publishSse('update-applied', {
      containerName: 'redis',
      operationId: 'op-name-only',
      batchId: null,
    });
    await flushPromises();

    expect(schedulePostTerminalReload).toHaveBeenCalledTimes(1);

    wrapper.unmount();
  });

  it('falls through to name lookup when newContainerId is a string not in the index', async () => {
    // Line 391 falsy branch: target.newContainerId is a string but
    // containerIndexById.get(newContainerId) returns undefined, so the early-
    // return is skipped and findContainerForOperationTarget falls through to
    // the linear name scan at line 397.
    const containers = ref([makeContainer({ id: 'c-name-fallback', name: 'myapp' })]);
    const { wrapper, schedulePostTerminalReload } = mountPipeline({ containers });

    publishSse('update-applied', {
      // containerId absent so the first branch (line 385) is skipped.
      // newContainerId is a string but not in the index.
      newContainerId: 'unknown-new-id',
      containerName: 'myapp',
      operationId: 'op-name-fb',
      batchId: null,
    });
    await flushPromises();

    // The container was resolved by name (line 399), so the terminal patch
    // applied successfully and schedulePostTerminalReload was called.
    expect(schedulePostTerminalReload).toHaveBeenCalledTimes(1);

    wrapper.unmount();
  });

  it('expired terminal SSE does NOT set lastUpdateFailureReason', async () => {
    // Mirrors the failed/succeeded pipeline tests but for the expired status.
    // expired is a non-notifying terminal: the "Updating" badge must clear
    // with no red failure banner and no toast.
    const activeOperation = makeOperation({ id: 'op-exp-pipeline' });
    const containers = ref([
      makeContainer({
        id: 'c1',
        name: 'nginx',
        lastUpdateFailureReason: undefined,
        lastUpdateFailureAt: undefined,
      } as Partial<Container>),
    ]);
    const hold = useOperationDisplayHold();
    hold.holdOperationDisplay({
      operationId: activeOperation.id,
      operation: activeOperation,
      containerId: 'c1',
      containerName: 'nginx',
    });
    const { wrapper, schedulePostTerminalReload } = mountPipeline({ containers });

    publishSse('update-operation-changed', {
      operationId: activeOperation.id,
      containerId: 'c1',
      containerName: 'nginx',
      status: 'expired',
    });
    await flushPromises();

    // No failure reason — expired is non-notifying.
    expect((containers.value[0] as Container).lastUpdateFailureReason).toBeUndefined();
    expect((containers.value[0] as Container).lastUpdateFailureAt).toBeUndefined();

    // schedulePostTerminalReload fires (resync the list).
    expect(schedulePostTerminalReload).toHaveBeenCalledTimes(1);

    // Hold is still in the settle window; clears after the settle timer.
    expect(hold.heldOperations.value.has(activeOperation.id)).toBe(true);
    await vi.advanceTimersByTimeAsync(OPERATION_DISPLAY_HOLD_MS);
    await flushPromises();
    expect(hold.heldOperations.value.has(activeOperation.id)).toBe(false);

    wrapper.unmount();
  });
});

describe('useContainerSsePatchPipeline ordering against the operations store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useFakeTimers();
    mockMapApiContainer.mockReset();
    mockMapApiContainer.mockImplementation((raw: unknown) => raw);
    useOperationDisplayHold().clearAllOperationDisplayHolds();
  });

  afterEach(() => {
    useOperationDisplayHold().clearAllOperationDisplayHolds();
    vi.useRealTimers();
  });

  function seedStoredOperation() {
    const store = useOperationStore();
    store.applyOperationChanged({
      operationId: 'op-1',
      containerId: 'c1',
      containerName: 'nginx',
      batchId: 'batch-9',
      queuePosition: 2,
      queueTotal: 4,
      status: 'in-progress',
      phase: 'health-gate',
    });
    return store;
  }

  const sparseOperationEvent = {
    operationId: 'op-1',
    containerId: 'c1',
    containerName: 'nginx',
    status: 'in-progress',
  };
  const expectedCarriedOperation = {
    phase: 'health-gate',
    batchId: 'batch-9',
    queuePosition: 2,
    queueTotal: 4,
  };

  // The store merges an event over the stored operation, so an event without
  // phase/batch fields wipes them. The hold has to read the stored operation
  // before that happens.
  it('hands the hold the pre-event operation when the store subscribed first', () => {
    const store = seedStoredOperation();
    store.start();
    const { wrapper } = mountPipeline({ containers: ref([makeContainer()]) });

    publishSse('update-operation-changed', sparseOperationEvent);

    expect(
      useOperationDisplayHold().getDisplayUpdateOperation({ id: 'c1', name: 'nginx' }),
    ).toMatchObject(expectedCarriedOperation);
    // ...and the store still applied the event afterwards.
    expect(store.byId['op-1']).toMatchObject({ status: 'in-progress', phase: undefined });

    wrapper.unmount();
    store.stop();
  });

  it('hands the hold the pre-event operation when the store subscribed last', () => {
    const store = seedStoredOperation();
    const { wrapper } = mountPipeline({ containers: ref([makeContainer()]) });
    store.start();

    publishSse('update-operation-changed', sparseOperationEvent);

    expect(
      useOperationDisplayHold().getDisplayUpdateOperation({ id: 'c1', name: 'nginx' }),
    ).toMatchObject(expectedCarriedOperation);

    wrapper.unmount();
    store.stop();
  });

  it('stops handling update events once unmounted', () => {
    const containers = ref([makeContainer()]);
    const { wrapper, schedulePostTerminalReload } = mountPipeline({ containers });
    wrapper.unmount();

    publishSse('update-operation-changed', { ...sparseOperationEvent, status: 'failed' });
    publishSse('update-applied', { operationId: 'op-2', containerId: 'c1' });
    publishSse('update-failed', { operationId: 'op-3', containerId: 'c1' });

    expect(schedulePostTerminalReload).not.toHaveBeenCalled();
    expect(
      useOperationDisplayHold().getDisplayUpdateOperation({ id: 'c1', name: 'nginx' }),
    ).toBeUndefined();
  });
});

describe('useContainerSsePatchPipeline lookup map reactivity', () => {
  function patchEvent(detail: Record<string, unknown>): Event {
    return new CustomEvent('x', { detail });
  }

  beforeEach(() => {
    setActivePinia(createPinia());
    mockMapApiContainer.mockReset();
    mockMapApiContainer.mockImplementation((raw: unknown) => raw);
  });

  it('recomputes a computed that reads the maps after an upsert and a remove', () => {
    const containers = ref([makeContainer()]);
    const { wrapper, pipeline, containerIdMap, containerMetaMap } = mountPipeline({ containers });
    const resolved = computed(() => ({
      id: containerIdMap.value.two,
      meta: containerMetaMap.value.c2,
    }));
    expect(resolved.value).toEqual({ id: undefined, meta: undefined });

    const raw = { id: 'c2', name: 'two' };
    pipeline.applyContainerPatch(patchEvent(raw), 'added');
    expect(resolved.value.id).toBe('c2');
    expect(resolved.value.meta).toEqual(raw);

    const updated = { ...raw, image: 'v2' };
    pipeline.applyContainerPatch(patchEvent(updated), 'updated');
    expect(resolved.value.meta).toEqual(updated);

    pipeline.applyContainerPatch(patchEvent(updated), 'removed');
    expect(resolved.value).toEqual({ id: undefined, meta: undefined });

    wrapper.unmount();
  });

  it('recomputes key iteration when a key is added or removed', () => {
    const containers = ref([makeContainer()]);
    const { wrapper, pipeline, containerIdMap, containerMetaMap } = mountPipeline({ containers });
    const idKeys = computed(() => Object.keys(containerIdMap.value).sort());
    const metaKeys = computed(() => Object.keys(containerMetaMap.value).sort());
    expect(idKeys.value).toEqual(['c1', 'nginx']);

    pipeline.applyContainerPatch(patchEvent({ id: 'c2', name: 'two' }), 'added');
    expect(idKeys.value).toEqual(['c1', 'c2', 'nginx', 'two']);
    expect(metaKeys.value).toEqual(['c2', 'two']);

    pipeline.applyContainerPatch(patchEvent({ id: 'c2', name: 'two' }), 'removed');
    expect(idKeys.value).toEqual(['c1', 'nginx']);
    expect(metaKeys.value).toEqual([]);

    wrapper.unmount();
  });

  it('does not recompute readers of an unrelated key', () => {
    const containers = ref([makeContainer()]);
    const { wrapper, pipeline, containerMetaMap } = mountPipeline({ containers });
    pipeline.applyContainerPatch(patchEvent({ id: 'c1', name: 'nginx' }), 'updated');
    let runs = 0;
    const meta = computed(() => {
      runs += 1;
      return containerMetaMap.value.c1;
    });
    expect(meta.value).toBeDefined();
    expect(runs).toBe(1);

    pipeline.applyContainerPatch(patchEvent({ id: 'c2', name: 'two' }), 'added');
    expect(meta.value).toBeDefined();
    expect(runs).toBe(1);

    pipeline.applyContainerPatch(patchEvent({ id: 'c1', name: 'nginx', image: 'v2' }), 'updated');
    expect(meta.value).toMatchObject({ image: 'v2' });
    expect(runs).toBe(2);

    wrapper.unmount();
  });

  describe('display-name aliases', () => {
    function mountWithAliasRows() {
      // The real mapper returns a row object distinct from the raw payload the
      // meta map keeps; the default passthrough mock would alias them.
      mockMapApiContainer.mockImplementation((raw: unknown) => ({ ...(raw as object) }));
      const containers = ref([makeContainer()]);
      return mountPipeline({ containers });
    }

    it('drops the display-name alias of a removed container from both maps', () => {
      const { wrapper, pipeline, containerIdMap, containerMetaMap } = mountWithAliasRows();
      const raw = { id: 'c2', name: 'two', displayName: 'Two Display' };
      pipeline.applyContainerPatch(patchEvent(raw), 'added');
      expect(containerIdMap.value['Two Display']).toBe('c2');

      pipeline.applyContainerPatch(patchEvent(raw), 'removed');

      expect(containerIdMap.value['Two Display']).toBeUndefined();
      expect(containerMetaMap.value['Two Display']).toBeUndefined();
      expect(containerIdMap.value.c2).toBeUndefined();
      expect(containerMetaMap.value.c2).toBeUndefined();
      wrapper.unmount();
    });

    it('drops the stored display-name alias when the removal payload omits it', () => {
      const { wrapper, pipeline, containerIdMap, containerMetaMap } = mountWithAliasRows();
      pipeline.applyContainerPatch(
        patchEvent({ id: 'c2', name: 'two', displayName: 'Two Display' }),
        'added',
      );

      pipeline.applyContainerPatch(patchEvent({ id: 'c2' }), 'removed');

      expect(containerIdMap.value['Two Display']).toBeUndefined();
      expect(containerMetaMap.value['Two Display']).toBeUndefined();
      expect(containerIdMap.value.c2).toBeUndefined();
      wrapper.unmount();
    });

    it('resolves the owner by name when the removal payload has no id', () => {
      const { wrapper, pipeline, containerIdMap, containerMetaMap } = mountWithAliasRows();
      pipeline.applyContainerPatch(patchEvent({ id: 'c2', name: 'two' }), 'added');

      pipeline.applyContainerPatch(patchEvent({ name: 'two' }), 'removed');

      expect(containerIdMap.value.two).toBeUndefined();
      expect(containerMetaMap.value.two).toBeUndefined();
      expect(containerIdMap.value.c2).toBe('c2');
      wrapper.unmount();
    });

    it('keeps an alias another container has taken since', () => {
      const { wrapper, pipeline, containerIdMap, containerMetaMap } = mountWithAliasRows();
      pipeline.applyContainerPatch(
        patchEvent({ id: 'c2', name: 'two', displayName: 'Shared' }),
        'added',
      );
      pipeline.applyContainerPatch(
        patchEvent({ id: 'c3', name: 'three', displayName: 'Shared' }),
        'added',
      );

      pipeline.applyContainerPatch(
        patchEvent({ id: 'c2', name: 'two', displayName: 'Shared' }),
        'removed',
      );

      expect(containerIdMap.value.Shared).toBe('c3');
      expect(containerMetaMap.value.Shared).toMatchObject({ id: 'c3' });
      expect(containerIdMap.value.c2).toBeUndefined();
      expect(containerIdMap.value.c3).toBe('c3');
      wrapper.unmount();
    });

    it('drops the old alias when a display name changes', () => {
      const { wrapper, pipeline, containerIdMap, containerMetaMap } = mountWithAliasRows();
      pipeline.applyContainerPatch(
        patchEvent({ id: 'c2', name: 'two', displayName: 'Old' }),
        'added',
      );

      pipeline.applyContainerPatch(
        patchEvent({ id: 'c2', name: 'two', displayName: 'New' }),
        'updated',
      );

      expect(containerIdMap.value.Old).toBeUndefined();
      expect(containerMetaMap.value.Old).toBeUndefined();
      expect(containerIdMap.value.New).toBe('c2');
      expect(containerMetaMap.value.New).toMatchObject({ displayName: 'New' });
      wrapper.unmount();
    });

    it('keeps a changed-from alias that another container has taken since', () => {
      const { wrapper, pipeline, containerIdMap, containerMetaMap } = mountWithAliasRows();
      pipeline.applyContainerPatch(
        patchEvent({ id: 'c2', name: 'two', displayName: 'Shared' }),
        'added',
      );
      pipeline.applyContainerPatch(
        patchEvent({ id: 'c3', name: 'three', displayName: 'Shared' }),
        'added',
      );

      pipeline.applyContainerPatch(
        patchEvent({ id: 'c2', name: 'two', displayName: 'Renamed' }),
        'updated',
      );

      expect(containerIdMap.value.Shared).toBe('c3');
      expect(containerMetaMap.value.Shared).toMatchObject({ id: 'c3' });
      expect(containerIdMap.value.Renamed).toBe('c2');
      wrapper.unmount();
    });

    it('keeps the alias when an update does not change the display name', () => {
      const { wrapper, pipeline, containerIdMap } = mountWithAliasRows();
      const raw = { id: 'c2', name: 'two', displayName: 'Same' };
      pipeline.applyContainerPatch(patchEvent(raw), 'added');

      pipeline.applyContainerPatch(patchEvent({ ...raw, image: 'v2' }), 'updated');

      expect(containerIdMap.value.Same).toBe('c2');
      wrapper.unmount();
    });
  });

  it('keeps the map objects and applies every event in a burst in order', () => {
    const containers = ref([makeContainer()]);
    const { wrapper, pipeline, containerIdMap, containerMetaMap } = mountPipeline({ containers });
    const idMapRef = containerIdMap.value;
    const metaMapRef = containerMetaMap.value;

    for (let index = 0; index < 200; index += 1) {
      pipeline.applyContainerPatch(
        patchEvent({ id: `b${index}`, name: `burst-${index}`, rev: 1 }),
        'added',
      );
    }
    for (let index = 0; index < 200; index += 2) {
      pipeline.applyContainerPatch(
        patchEvent({ id: `b${index}`, name: `burst-${index}`, rev: 2 }),
        'updated',
      );
    }
    for (let index = 1; index < 200; index += 2) {
      pipeline.applyContainerPatch(
        patchEvent({ id: `b${index}`, name: `burst-${index}` }),
        'removed',
      );
    }

    expect(containerIdMap.value).toBe(idMapRef);
    expect(containerMetaMap.value).toBe(metaMapRef);
    expect(containerIdMap.value.b0).toBe('b0');
    expect(containerIdMap.value['burst-198']).toBe('b198');
    expect(containerIdMap.value.b1).toBeUndefined();
    expect(containerMetaMap.value.b199).toBeUndefined();
    expect(containerMetaMap.value.b100).toMatchObject({ rev: 2 });
    expect(Object.keys(containerMetaMap.value)).toHaveLength(200);

    wrapper.unmount();
  });
});
