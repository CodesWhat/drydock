import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, ref } from 'vue';
import { useOperationDisplayHold } from '@/composables/useOperationDisplayHold';
import type { Container } from '@/types/container';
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

function mountPipeline(rows: Container[] = threeRows()) {
  const containers = ref<Container[]>(rows);
  const idMap: Record<string, string> = {};
  const metaMap: Record<string, unknown> = {};
  for (const row of rows) {
    idMap[row.id] = row.id;
    idMap[row.name] = row.id;
    metaMap[row.id] = { id: row.id };
    metaMap[row.name] = { id: row.id };
  }
  const containerIdMap = ref<Record<string, string>>(idMap);
  const containerMetaMap = ref<Record<string, unknown>>(metaMap);
  const loadContainers = vi.fn().mockResolvedValue(undefined);
  let pipeline!: ReturnType<typeof useContainerSsePatchPipeline>;

  const wrapper = mount(
    defineComponent({
      setup() {
        pipeline = useContainerSsePatchPipeline({
          containers,
          containerIdMap,
          containerMetaMap,
          selectedContainerId: ref(undefined),
          loadContainers,
          loadDetailSecurityData: vi.fn().mockResolvedValue(undefined),
          reconcileHoldsAgainstContainers: vi.fn(),
          schedulePostTerminalReload: vi.fn(),
        });
        return {};
      },
      template: '<div />',
    }),
  );

  return { wrapper, pipeline, containers, containerIdMap, containerMetaMap, loadContainers };
}

function detailEvent(detail: unknown) {
  return new CustomEvent('x', { detail }) as Event;
}

const ids = (rows: Container[]) => rows.map((row) => row.id);

describe('useContainerSsePatchPipeline mutation gaps', () => {
  let mounted: { unmount: () => void } | undefined;

  function mountTracked(rows?: Container[]) {
    const result = mountPipeline(rows);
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
    vi.restoreAllMocks();
  });

  describe('index bookkeeping', () => {
    it('forgets the old id of a row whose id changed', () => {
      const { pipeline, containers, containerIdMap } = mountTracked();
      containerIdMap.value['c2-new'] = 'c2';

      pipeline.applyContainerPatch(detailEvent({ id: 'c2-new', name: 'two' }), 'updated');
      pipeline.applyContainerPatch(
        detailEvent({ id: 'c2', name: 'reborn', image: 'redis' }),
        'updated',
      );

      expect(ids(containers.value)).toEqual(['c1', 'c2-new', 'c3', 'c2']);
      expect(containers.value[1]?.image).toBe('nginx');
    });

    it('does not index a row that lost its id', () => {
      const { pipeline, containers } = mountTracked();

      pipeline.applyContainerPatch(detailEvent({ id: '', name: 'two' }), 'updated');
      expect(containers.value[1]?.name).toBe('two');
      expect(ids(containers.value)).toEqual(['c1', '', 'c3']);

      pipeline.applyContainerPatch(detailEvent({ id: 'c1', name: 'one' }), 'removed');
      expect(ids(containers.value)).toEqual(['', 'c3']);

      pipeline.applyContainerPatch(
        detailEvent({ id: 'c2', name: 'reborn', image: 'redis' }),
        'updated',
      );
      expect(ids(containers.value)).toEqual(['', 'c3', 'c2']);
      expect(containers.value[0]?.image).toBe('nginx');
    });

    it('keeps earlier rows indexed when a new row is appended', () => {
      const { pipeline, containers } = mountTracked();

      pipeline.applyContainerPatch(detailEvent({ id: 'n1', name: 'n1' }), 'added');
      pipeline.applyContainerPatch(detailEvent({ id: 'c1', name: 'one' }), 'removed');
      pipeline.applyContainerPatch(
        detailEvent({ id: 'c2', name: 'two', image: 'redis' }),
        'updated',
      );

      expect(ids(containers.value)).toEqual(['c2', 'c3', 'n1']);
      expect(containers.value[0]?.image).toBe('redis');
    });

    it('releases the slot a reused id used to occupy', () => {
      const { pipeline, containers, containerIdMap } = mountTracked();
      containerIdMap.value.c3 = 'c2';

      pipeline.applyContainerPatch(detailEvent({ id: 'c3', name: 'two' }), 'updated');
      expect(ids(containers.value)).toEqual(['c1', 'c3', 'c3']);

      pipeline.applyContainerPatch(detailEvent({ id: 'c1', name: 'one' }), 'removed');
      pipeline.applyContainerPatch(
        detailEvent({ id: 'c3', name: 'again', image: 'redis' }),
        'updated',
      );

      expect(containers.value[0]?.image).toBe('redis');
      expect(containers.value[1]?.image).toBe('nginx');
    });
  });

  describe('payload handling', () => {
    it('reloads the list for a detail that is a function', async () => {
      const { pipeline, containers, loadContainers } = mountTracked();

      pipeline.applyContainerPatch(
        detailEvent(function namedDetail() {
          return undefined;
        }),
        'added',
      );
      await flushPromises();

      expect(loadContainers).toHaveBeenCalledTimes(1);
      expect(ids(containers.value)).toEqual(['c1', 'c2', 'c3']);
    });

    it('looks the row up by name when the payload id is empty', () => {
      const { pipeline, containers } = mountTracked();

      pipeline.applyContainerPatch(
        detailEvent({ id: '', name: 'three', image: 'redis' }),
        'updated',
      );

      expect(containers.value).toHaveLength(3);
      expect(containers.value[2]?.image).toBe('redis');
    });
  });

  describe('lookup maps', () => {
    it('does not reorder the lookup maps when a container keeps its name', () => {
      const { pipeline, containerIdMap, containerMetaMap } = mountTracked();
      pipeline.applyContainerPatch(detailEvent({ id: 'c1', name: 'one' }), 'updated');
      const idKeys = Object.keys(containerIdMap.value);
      const metaKeys = Object.keys(containerMetaMap.value);

      pipeline.applyContainerPatch(
        detailEvent({ id: 'c1', name: 'one', image: 'redis' }),
        'updated',
      );

      expect(Object.keys(containerIdMap.value)).toEqual(idKeys);
      expect(Object.keys(containerMetaMap.value)).toEqual(metaKeys);
    });

    it('leaves unrelated meta alone when a name-only removal matches nothing', () => {
      const { pipeline, containerMetaMap } = mountTracked();
      containerMetaMap.value.ghost = { name: 'ghost' };

      pipeline.applyContainerPatch(detailEvent({ name: 'ghost' }), 'removed');

      expect(containerMetaMap.value.ghost).toEqual({ name: 'ghost' });
    });

    it('keeps meta that has no id mapping when its id is removed', () => {
      const { pipeline, containerMetaMap } = mountTracked();
      containerMetaMap.value.c9 = { id: 'c9' };

      pipeline.applyContainerPatch(detailEvent({ id: 'c9', name: 'nine' }), 'removed');

      expect(containerMetaMap.value.c9).toEqual({ id: 'c9' });
    });
  });

  describe('operation targets', () => {
    function failedOperation(target: Record<string, unknown>) {
      return { operationId: 'op-1', status: 'failed', lastError: 'boom happened', ...target };
    }

    const failedRows = (rows: Container[]) =>
      rows.filter((row) => row.lastUpdateFailureReason !== undefined).map((row) => row.id);

    it('does not resolve an empty containerId to a row without an id', () => {
      const { pipeline, containers } = mountTracked([
        makeContainer({ id: '', name: 'blank' }),
        makeContainer({ id: 'c2', name: 'two' }),
      ]);

      pipeline.applyOperationPatch(failedOperation({ containerId: '' }));

      expect(failedRows(containers.value)).toEqual([]);
    });

    it('does not resolve a missing name to a row without a name', () => {
      const { pipeline, containers } = mountTracked([
        makeContainer({ id: 'c1', name: undefined as unknown as string }),
        makeContainer({ id: 'c2', name: 'two' }),
      ]);

      pipeline.applyOperationPatch(failedOperation({}));

      expect(failedRows(containers.value)).toEqual([]);
    });
  });
});
