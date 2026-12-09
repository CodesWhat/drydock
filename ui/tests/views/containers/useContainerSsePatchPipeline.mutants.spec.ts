import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, ref } from 'vue';
import { i18n } from '@/boot/i18n';
import { useOperationDisplayHold } from '@/composables/useOperationDisplayHold';
import { useOperationStore } from '@/stores/operations';
import type { Container, ContainerUpdateOperation } from '@/types/container';
import { useContainerSsePatchPipeline } from '@/views/containers/useContainerSsePatchPipeline';

vi.mock('@/utils/container-mapper', () => ({
  mapApiContainer: (raw: unknown) => raw,
}));

function makeContainer(overrides: Partial<Container> = {}): Container {
  return {
    id: 'c1',
    name: 'one',
    image: 'nginx',
    currentTag: '1.0.0',
    status: 'running',
    updateKind: 'minor',
    server: 'local',
    ...overrides,
  } as Container;
}

function threeRows() {
  return [
    makeContainer({ id: 'c1', name: 'one' }),
    makeContainer({ id: 'c2', name: 'two' }),
    makeContainer({ id: 'c3', name: 'three' }),
  ];
}

function maps(rows: Container[]) {
  const idMap: Record<string, string> = {};
  const metaMap: Record<string, unknown> = {};
  for (const row of rows) {
    idMap[row.id] = row.id;
    idMap[row.name] = row.id;
    metaMap[row.id] = { id: row.id };
    metaMap[row.name] = { id: row.id };
  }
  return { idMap, metaMap };
}

function mountPipeline(
  options: {
    rows?: Container[];
    selectedContainerId?: string;
    withRefreshServerNames?: boolean;
  } = {},
) {
  const rows = options.rows ?? threeRows();
  const containers = ref<Container[]>(rows);
  const { idMap, metaMap } = maps(rows);
  const containerIdMap = ref<Record<string, string>>(idMap);
  const containerMetaMap = ref<Record<string, unknown>>(metaMap);
  const loadContainers = vi.fn().mockResolvedValue(undefined);
  const loadDetailSecurityData = vi.fn().mockResolvedValue(undefined);
  const reconcileHoldsAgainstContainers = vi.fn();
  const schedulePostTerminalReload = vi.fn();
  const refreshServerNames = vi.fn();
  let pipeline!: ReturnType<typeof useContainerSsePatchPipeline>;

  const wrapper = mount(
    defineComponent({
      setup() {
        pipeline = useContainerSsePatchPipeline({
          containers,
          containerIdMap,
          containerMetaMap,
          selectedContainerId: ref(options.selectedContainerId),
          loadContainers,
          loadDetailSecurityData,
          reconcileHoldsAgainstContainers,
          schedulePostTerminalReload,
          ...(options.withRefreshServerNames ? { refreshServerNames } : {}),
        });
        return {};
      },
      template: '<div />',
    }),
  );

  return {
    wrapper,
    pipeline,
    containers,
    containerIdMap,
    containerMetaMap,
    loadContainers,
    loadDetailSecurityData,
    reconcileHoldsAgainstContainers,
    schedulePostTerminalReload,
    refreshServerNames,
  };
}

function detailEvent(detail: unknown) {
  return new CustomEvent('x', { detail });
}

const ids = (rows: Container[]) => rows.map((row) => row.id);

describe('useContainerSsePatchPipeline mutation pins', () => {
  let mounted: { unmount: () => void } | undefined;

  function mountTracked(options: Parameters<typeof mountPipeline>[0] = {}) {
    const result = mountPipeline(options);
    mounted = result.wrapper;
    return result;
  }

  beforeEach(() => {
    setActivePinia(createPinia());
    useOperationDisplayHold().clearAllOperationDisplayHolds();
  });

  afterEach(() => {
    mounted?.unmount();
    mounted = undefined;
    useOperationDisplayHold().clearAllOperationDisplayHolds();
    vi.useRealTimers();
    vi.restoreAllMocks();
    i18n.global.locale.value = 'en';
  });

  describe('row index bookkeeping', () => {
    it('keeps later rows addressable after earlier rows are removed', async () => {
      const { pipeline, containers } = mountTracked({
        rows: ['a', 'b', 'c', 'd'].map((id) => makeContainer({ id, name: id })),
      });

      pipeline.applyContainerPatch(detailEvent({ id: 'c', name: 'c' }) as Event, 'removed');
      pipeline.applyContainerPatch(detailEvent({ id: 'b', name: 'b' }) as Event, 'removed');
      expect(ids(containers.value)).toEqual(['a', 'd']);

      pipeline.applyContainerPatch(
        detailEvent({ id: 'b', name: 'b', image: 'redis' }) as Event,
        'updated',
      );
      expect(ids(containers.value)).toEqual(['a', 'd', 'b']);
      expect(containers.value[1]?.image).toBe('nginx');

      pipeline.applyContainerPatch(
        detailEvent({ id: 'd', name: 'd', image: 'caddy' }) as Event,
        'updated',
      );
      expect(ids(containers.value)).toEqual(['a', 'd', 'b']);
      expect(containers.value[1]?.image).toBe('caddy');
    });

    it('does not resurrect a removed row that sits next to rows without an id', async () => {
      const { pipeline, containers } = mountTracked({
        rows: [
          makeContainer({ id: 'a', name: 'a' }),
          makeContainer({ id: '', name: 'blank-1' }),
          makeContainer({ id: 'b', name: 'b' }),
          makeContainer({ id: '', name: 'blank-2' }),
          makeContainer({ id: 'c', name: 'c' }),
        ],
      });

      pipeline.applyContainerPatch(detailEvent({ id: 'a', name: 'a' }) as Event, 'removed');
      pipeline.applyContainerPatch(detailEvent({ id: 'b', name: 'b' }) as Event, 'removed');
      expect(containers.value.map((row) => row.name)).toEqual(['blank-1', 'blank-2', 'c']);

      pipeline.applyContainerPatch(
        detailEvent({ id: 'b', name: 'b', image: 'redis' }) as Event,
        'updated',
      );
      expect(containers.value.map((row) => row.name)).toEqual(['blank-1', 'blank-2', 'c', 'b']);
    });

    it('appends an unknown container instead of overwriting another row', () => {
      const { pipeline, containers } = mountTracked();

      pipeline.applyContainerPatch(
        detailEvent({ id: 'zzz', name: 'zzz', image: 'redis' }) as Event,
        'updated',
      );

      expect(ids(containers.value)).toEqual(['c1', 'c2', 'c3', 'zzz']);
      expect(containers.value[1]?.image).toBe('nginx');
    });

    it('appends an unknown name-only payload instead of overwriting another row', () => {
      const { pipeline, containers } = mountTracked();

      pipeline.applyContainerPatch(
        detailEvent({ name: 'ghost', image: 'redis' }) as Event,
        'updated',
      );

      expect(containers.value.map((row) => row.name)).toEqual(['one', 'two', 'three', 'ghost']);
      expect(containers.value[1]?.image).toBe('nginx');
    });

    it('ignores a removal for an unknown container', () => {
      const { pipeline, containers } = mountTracked();

      pipeline.applyContainerPatch(detailEvent({ id: 'zzz', name: 'zzz' }) as Event, 'removed');

      expect(ids(containers.value)).toEqual(['c1', 'c2', 'c3']);
    });

    it('updates an added container in place on its next patch', () => {
      const { pipeline, containers } = mountTracked();

      pipeline.applyContainerPatch(detailEvent({ id: 'n1', name: 'n1' }) as Event, 'added');
      pipeline.applyContainerPatch(
        detailEvent({ id: 'n1', name: 'n1', image: 'redis' }) as Event,
        'updated',
      );

      expect(ids(containers.value)).toEqual(['c1', 'c2', 'c3', 'n1']);
      expect(containers.value[3]?.image).toBe('redis');
    });

    it('follows a container whose id changes in place', () => {
      const { pipeline, containers, containerIdMap } = mountTracked();
      containerIdMap.value = { ...containerIdMap.value, 'c2-new': 'c2' };

      pipeline.applyContainerPatch(detailEvent({ id: 'c2-new', name: 'two' }) as Event, 'updated');
      expect(ids(containers.value)).toEqual(['c1', 'c2-new', 'c3']);

      pipeline.applyContainerPatch(
        detailEvent({ id: 'c2-new', name: 'two', image: 'redis' }) as Event,
        'updated',
      );
      expect(ids(containers.value)).toEqual(['c1', 'c2-new', 'c3']);
      expect(containers.value[1]?.image).toBe('redis');
    });
  });

  describe('server name refresh', () => {
    it('refreshes server names only when a row appears, disappears or changes server', () => {
      const { pipeline, refreshServerNames } = mountTracked({ withRefreshServerNames: true });

      pipeline.applyContainerPatch(
        detailEvent({ id: 'c1', name: 'one', server: 'local' }) as Event,
        'updated',
      );
      expect(refreshServerNames).not.toHaveBeenCalled();

      pipeline.applyContainerPatch(
        detailEvent({ id: 'c1', name: 'one', server: 'remote' }) as Event,
        'updated',
      );
      expect(refreshServerNames).toHaveBeenCalledTimes(1);
    });

    it('updates a row whose server changed when no refresh callback is provided', () => {
      const { pipeline, containers } = mountTracked();

      expect(() =>
        pipeline.applyContainerPatch(
          detailEvent({ id: 'c1', name: 'one', server: 'remote' }) as Event,
          'updated',
        ),
      ).not.toThrow();
      expect(containers.value[0]?.server).toBe('remote');
    });
  });

  describe('lookup maps', () => {
    it('leaves the lookup maps alone for a payload without an id', () => {
      const { pipeline, containerIdMap, containerMetaMap } = mountTracked();
      const idMapBefore = { ...containerIdMap.value };
      const metaMapBefore = { ...containerMetaMap.value };

      pipeline.applyContainerPatch(detailEvent({ name: 'ghost' }) as Event, 'added');

      expect(containerIdMap.value).toEqual(idMapBefore);
      expect(containerMetaMap.value).toEqual(metaMapBefore);
    });

    it('registers only the id for a payload without a name', () => {
      const { pipeline, containerIdMap, containerMetaMap } = mountTracked();
      const idKeysBefore = Object.keys(containerIdMap.value);

      pipeline.applyContainerPatch(detailEvent({ id: 'c9' }) as Event, 'added');

      expect(Object.keys(containerIdMap.value).sort()).toEqual([...idKeysBefore, 'c9'].sort());
      expect(Object.keys(containerMetaMap.value).sort()).toEqual([...idKeysBefore, 'c9'].sort());
    });

    it('registers a trimmed-non-empty displayName ahead of the name', () => {
      const { pipeline, containerIdMap } = mountTracked();

      pipeline.applyContainerPatch(
        detailEvent({ id: 'c9', name: 'nine', displayName: 'Nine' }) as Event,
        'added',
      );
      pipeline.applyContainerPatch(
        detailEvent({ id: 'c8', name: 'eight', displayName: '   ' }) as Event,
        'added',
      );

      expect(containerIdMap.value.Nine).toBe('c9');
      expect(containerIdMap.value.nine).toBeUndefined();
      expect(containerIdMap.value.eight).toBe('c8');
    });

    it('drops only the removed container from both lookup maps', () => {
      const { pipeline, containerIdMap, containerMetaMap } = mountTracked();

      pipeline.applyContainerPatch(detailEvent({ id: 'c1', name: 'one' }) as Event, 'removed');

      expect(containerIdMap.value).toEqual({ c2: 'c2', two: 'c2', c3: 'c3', three: 'c3' });
      expect(Object.keys(containerMetaMap.value).sort()).toEqual(
        ['c2', 'c3', 'three', 'two'].sort(),
      );
    });

    it('drops just the name entry when the removal payload only has a name', () => {
      const { pipeline, containers, containerIdMap, containerMetaMap } = mountTracked();

      pipeline.applyContainerPatch(detailEvent({ name: 'one' }) as Event, 'removed');

      expect(ids(containers.value)).toEqual(['c2', 'c3']);
      expect(containerIdMap.value.one).toBeUndefined();
      expect(containerIdMap.value.c1).toBe('c1');
      expect(containerMetaMap.value.one).toBeUndefined();
      expect(containerMetaMap.value.c1).toBeDefined();
    });

    it('does not replace the lookup maps when the removed container was never mapped', () => {
      const { pipeline, containerIdMap, containerMetaMap } = mountTracked();
      const idMapRef = containerIdMap.value;
      const metaMapRef = containerMetaMap.value;

      pipeline.applyContainerPatch(detailEvent({ id: 'zzz', name: 'zzz' }) as Event, 'removed');

      expect(containerIdMap.value).toBe(idMapRef);
      expect(containerMetaMap.value).toBe(metaMapRef);
    });
  });

  describe('operation events', () => {
    function failedOperation(target: Record<string, unknown>) {
      return detailEvent({
        operationId: 'op-1',
        status: 'failed',
        lastError: 'boom happened',
        ...target,
      }) as Event;
    }

    const failedRows = (rows: Container[]) =>
      rows.filter((row) => row.lastUpdateFailureReason !== undefined).map((row) => row.id);

    it('resolves the row by containerId ahead of the name', () => {
      const { pipeline, containers } = mountTracked();

      pipeline.applyOperationPatch(failedOperation({ containerId: 'c3', containerName: 'one' }));

      expect(failedRows(containers.value)).toEqual(['c3']);
    });

    it('falls back to newContainerId when the containerId is unknown', () => {
      const { pipeline, containers } = mountTracked();

      pipeline.applyOperationPatch(
        failedOperation({ containerId: 'gone', newContainerId: 'c2', containerName: 'one' }),
      );

      expect(failedRows(containers.value)).toEqual(['c2']);
    });

    it('prefers newContainerId over the name when there is no containerId', () => {
      const { pipeline, containers } = mountTracked();

      pipeline.applyOperationPatch(failedOperation({ newContainerId: 'c2', containerName: 'one' }));

      expect(failedRows(containers.value)).toEqual(['c2']);
    });

    it('falls back to the container name when neither id is known', () => {
      const { pipeline, containers } = mountTracked();

      pipeline.applyOperationPatch(
        failedOperation({ containerId: 'gone', newContainerId: 'gone-too', containerName: 'two' }),
      );

      expect(failedRows(containers.value)).toEqual(['c2']);
    });

    it('resolves a name-only event to the matching row', () => {
      const { pipeline, containers } = mountTracked();

      pipeline.applyOperationPatch(failedOperation({ containerName: 'three' }));

      expect(failedRows(containers.value)).toEqual(['c3']);
    });

    it('does nothing for an event without any target', () => {
      const { pipeline, containers, schedulePostTerminalReload } = mountTracked();

      pipeline.applyOperationPatch(failedOperation({}));

      expect(failedRows(containers.value)).toEqual([]);
      expect(schedulePostTerminalReload).toHaveBeenCalledTimes(1);
    });

    it('carries the stored operation into the held operation of the same id', () => {
      const store = useOperationStore();
      const stored: ContainerUpdateOperation = {
        id: 'op-1',
        status: 'in-progress',
        phase: 'health-gate',
        updatedAt: '2026-05-02T12:00:00.000Z',
        batchId: 'batch-9',
        queuePosition: 3,
        queueTotal: 4,
      };
      vi.spyOn(store, 'getOperationForContainer').mockReturnValue(stored);
      const { pipeline } = mountTracked();

      pipeline.applyOperationPatch(
        detailEvent({ operationId: 'op-1', status: 'in-progress', containerId: 'c1' }) as Event,
      );

      expect(
        useOperationDisplayHold().getDisplayUpdateOperation({ id: 'c1', name: 'one' }),
      ).toMatchObject({
        batchId: 'batch-9',
        queuePosition: 3,
        queueTotal: 4,
        phase: 'health-gate',
      });
    });

    it('ignores an operation event without a detail payload', () => {
      const { pipeline, schedulePostTerminalReload } = mountTracked();

      expect(() => pipeline.applyOperationPatch(undefined as never)).not.toThrow();
      expect(() => pipeline.applyOperationPatch(detailEvent(undefined) as Event)).not.toThrow();
      expect(schedulePostTerminalReload).not.toHaveBeenCalled();
    });
  });

  describe('failure reason on the row', () => {
    const generic = () => i18n.global.t('containerComponents.groupedViews.updateFailed');

    it('stamps the generic failure text and time for a plain failed update', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-05-02T12:00:00.000Z'));
      const { pipeline, containers } = mountTracked();

      pipeline.applyOperationPatch(
        detailEvent({ operationId: 'op-1', status: 'failed', containerId: 'c1' }) as Event,
      );

      expect(containers.value[0]?.lastUpdateFailureReason).toBe(generic());
      expect(containers.value[0]?.lastUpdateFailureAt).toBe(Date.now());
    });

    it('stamps the generic failure text for a lifecycle failure with no error', () => {
      const { containers } = mountTracked();

      globalThis.dispatchEvent(
        new CustomEvent('dd:sse-update-failed', {
          detail: { operationId: 'op-1', containerId: 'c1' },
        }),
      );

      expect(containers.value[0]?.lastUpdateFailureReason).toBe(generic());
    });

    it('records a rollback but not an operator cancellation', () => {
      const { pipeline, containers } = mountTracked();

      pipeline.applyOperationPatch(
        detailEvent({
          operationId: 'op-1',
          status: 'rolled-back',
          containerId: 'c1',
          rollbackReason: 'cancelled',
        }) as Event,
      );
      expect(containers.value[0]?.lastUpdateFailureReason).toBeUndefined();

      containers.value[2]!.lastUpdateFailureReason = 'earlier failure';
      containers.value[2]!.lastUpdateFailureAt = 123;
      pipeline.applyOperationPatch(
        detailEvent({
          operationId: 'op-2',
          status: 'rolled-back',
          containerId: 'c3',
          rollbackReason: 'cancelled',
        }) as Event,
      );
      expect(containers.value[2]?.lastUpdateFailureReason).toBe('earlier failure');
      expect(containers.value[2]?.lastUpdateFailureAt).toBe(123);

      pipeline.applyOperationPatch(
        detailEvent({
          operationId: 'op-3',
          status: 'rolled-back',
          containerId: 'c2',
          rollbackReason: 'health-gate-failed',
        }) as Event,
      );
      expect(containers.value[1]?.lastUpdateFailureReason).toBeDefined();
    });

    it('clears a stale failure on success and leaves it alone on silent terminal statuses', () => {
      const { pipeline, containers } = mountTracked();
      for (const row of containers.value) {
        row.lastUpdateFailureReason = 'earlier failure';
        row.lastUpdateFailureAt = 123;
      }

      pipeline.applyOperationPatch(
        detailEvent({ operationId: 'op-1', status: 'expired', containerId: 'c1' }) as Event,
      );
      pipeline.applyOperationPatch(
        detailEvent({
          operationId: 'op-2',
          status: 'skipped-dependency',
          containerId: 'c2',
        }) as Event,
      );
      expect(containers.value[0]?.lastUpdateFailureReason).toBe('earlier failure');
      expect(containers.value[1]?.lastUpdateFailureReason).toBe('earlier failure');
      expect(containers.value[1]?.lastUpdateFailureAt).toBe(123);

      pipeline.applyOperationPatch(
        detailEvent({ operationId: 'op-3', status: 'succeeded', containerId: 'c3' }) as Event,
      );
      expect(containers.value[2]?.lastUpdateFailureReason).toBeUndefined();
      expect(containers.value[2]?.lastUpdateFailureAt).toBeUndefined();
    });
  });

  describe('list refresh events', () => {
    it('reloads containers on connect and only reloads detail data with a selection', async () => {
      const unselected = mountTracked();

      globalThis.dispatchEvent(new CustomEvent('dd:sse-connected'));
      await flushPromises();
      expect(unselected.loadContainers).toHaveBeenCalledTimes(1);
      expect(unselected.loadDetailSecurityData).not.toHaveBeenCalled();
      unselected.wrapper.unmount();

      const selected = mountTracked({ selectedContainerId: 'c1' });
      globalThis.dispatchEvent(new CustomEvent('dd:sse-resync-required'));
      await flushPromises();
      expect(selected.loadContainers).toHaveBeenCalledTimes(1);
      expect(selected.loadDetailSecurityData).toHaveBeenCalledTimes(1);
    });

    it('only refreshes detail data on scan completion, and only with a selection', async () => {
      const unselected = mountTracked();

      globalThis.dispatchEvent(new CustomEvent('dd:sse-scan-completed'));
      await flushPromises();
      expect(unselected.loadDetailSecurityData).not.toHaveBeenCalled();
      unselected.wrapper.unmount();

      const selected = mountTracked({ selectedContainerId: 'c1' });
      globalThis.dispatchEvent(new CustomEvent('dd:sse-scan-completed'));
      await flushPromises();
      expect(selected.loadDetailSecurityData).toHaveBeenCalledTimes(1);
      expect(selected.loadContainers).not.toHaveBeenCalled();
    });
  });

  describe('unmount', () => {
    it('stops listening to every SSE event', async () => {
      const view = mountTracked({ selectedContainerId: 'c1' });
      view.wrapper.unmount();
      mounted = undefined;
      const rowsBefore = ids(view.containers.value);

      const dispatch = (name: string, detail?: unknown) =>
        globalThis.dispatchEvent(new CustomEvent(name, { detail }));
      dispatch('dd:sse-scan-completed');
      dispatch('dd:sse-connected');
      dispatch('dd:sse-resync-required');
      dispatch('dd:sse-container-added', { id: 'late', name: 'late' });
      dispatch('dd:sse-container-updated', { id: 'late-2', name: 'late-2' });
      dispatch('dd:sse-container-removed', { id: 'c1', name: 'one' });
      dispatch('dd:sse-update-operation-changed', { operationId: 'op-1', status: 'failed' });
      dispatch('dd:sse-update-applied', { operationId: 'op-2', containerId: 'c1' });
      dispatch('dd:sse-update-failed', { operationId: 'op-3', containerId: 'c1' });
      await flushPromises();

      expect(ids(view.containers.value)).toEqual(rowsBefore);
      expect(view.loadContainers).not.toHaveBeenCalled();
      expect(view.loadDetailSecurityData).not.toHaveBeenCalled();
      expect(view.schedulePostTerminalReload).not.toHaveBeenCalled();
      expect(view.reconcileHoldsAgainstContainers).not.toHaveBeenCalled();
    });
  });
});
