import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent } from 'vue';
import {
  applyUpdateOperationSseToHold,
  type HoldSourceContainer,
  useOperationDisplayHold,
} from '@/composables/useOperationDisplayHold';
import {
  OPERATION_ACTIVE_HOLD_MS,
  OPERATION_DISPLAY_HOLD_MS,
  useOperationDisplayHoldStore,
} from '@/stores/operationDisplayHold';
import { useOperationStore } from '@/stores/operations';

const container: HoldSourceContainer = {
  id: 'c1',
  identityKey: 'key-c1',
  name: 'web',
  status: 'running',
  updateKind: 'minor',
  newTag: '1.1.0',
  currentTag: '1.0.0',
  image: 'nginx',
};
const ref = { id: 'c1', identityKey: 'key-c1', name: 'web' };

function holdActive(operationId = 'op-1') {
  applyUpdateOperationSseToHold({
    parsed: {
      operationId,
      containerId: 'c1',
      containerName: 'web',
      status: 'in-progress',
      phase: 'pulling',
    },
    resolveContainer: () => container,
  });
}

function terminate(onHoldReleased?: () => void, operationId = 'op-1') {
  return applyUpdateOperationSseToHold({
    parsed: { operationId, containerId: 'c1', containerName: 'web', status: 'succeeded' },
    resolveContainer: () => container,
    onHoldReleased,
  });
}

function mountConsumer() {
  return mount(
    defineComponent({
      setup() {
        useOperationDisplayHold();
        return () => null;
      },
    }),
  );
}

describe('operation display hold store', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-13T12:00:00.000Z'));
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('timing, read through the operations store', () => {
    it('shows the held operation until the settle window ends', () => {
      const operations = useOperationStore();
      holdActive();
      expect(operations.getOperationForContainer(ref)?.status).toBe('in-progress');

      terminate();
      vi.advanceTimersByTime(OPERATION_DISPLAY_HOLD_MS - 1);
      expect(operations.getOperationForContainer(ref)?.status).toBe('in-progress');
      expect(operations.isContainerUpdateActive(ref)).toBe(true);

      vi.advanceTimersByTime(1);
      expect(operations.getOperationForContainer(ref)).toBeUndefined();
      expect(operations.isContainerUpdateActive(ref)).toBe(false);
    });

    it('settles for 1500 ms', () => {
      expect(OPERATION_DISPLAY_HOLD_MS).toBe(1500);
      expect(OPERATION_ACTIVE_HOLD_MS).toBe(10 * 60 * 1000);
    });

    it('stops holding an active operation after the 10 minute cap', () => {
      const operations = useOperationStore();
      holdActive();

      vi.advanceTimersByTime(OPERATION_ACTIVE_HOLD_MS - 1);
      expect(operations.getOperationForContainer(ref)?.status).toBe('in-progress');

      vi.advanceTimersByTime(1);
      expect(operations.getOperationForContainer(ref)).toBeUndefined();
    });

    it('bypasses the hold when a reconcile path passes ignoreHold', () => {
      const operations = useOperationStore();
      holdActive();

      expect(operations.isContainerUpdateActive(ref, { ignoreHold: true })).toBe(false);
      expect(operations.getOperationForContainer(ref, { ignoreHold: true })).toBeUndefined();
      expect(operations.isContainerUpdateActive(ref)).toBe(true);
    });

    it('releases a held container whose list row shows no active operation', () => {
      const operations = useOperationStore();
      const store = useOperationDisplayHoldStore();
      holdActive();

      store.reconcileHoldsAgainstContainers([ref], undefined, undefined, (candidate) =>
        operations.isContainerUpdateActive(candidate, { ignoreHold: true }),
      );

      vi.advanceTimersByTime(OPERATION_DISPLAY_HOLD_MS);
      expect(operations.isContainerUpdateActive(ref)).toBe(false);
    });
  });

  describe('two views showing the same container', () => {
    it('keeps one hold and one release, and runs each view callback once', () => {
      const store = useOperationDisplayHoldStore();
      const heldOperations = store.getHeldOperationsRef();
      const firstView = vi.fn();
      const secondView = vi.fn();

      holdActive();
      holdActive();
      expect(heldOperations.value.size).toBe(1);

      terminate(firstView);
      terminate(secondView);
      expect(vi.getTimerCount()).toBe(1);

      vi.advanceTimersByTime(OPERATION_DISPLAY_HOLD_MS - 1);
      expect(firstView).not.toHaveBeenCalled();
      expect(secondView).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(firstView).toHaveBeenCalledTimes(1);
      expect(secondView).toHaveBeenCalledTimes(1);
      expect(heldOperations.value.size).toBe(0);

      vi.advanceTimersByTime(OPERATION_ACTIVE_HOLD_MS);
      expect(firstView).toHaveBeenCalledTimes(1);
      expect(secondView).toHaveBeenCalledTimes(1);
    });
  });

  describe('consumer lifetime', () => {
    it('keeps holds while any consumer remains and clears them when the last one goes', () => {
      const store = useOperationDisplayHoldStore();
      const heldOperations = store.getHeldOperationsRef();
      const onReleased = vi.fn();
      const releaseFirst = store.registerConsumer();
      const releaseSecond = store.registerConsumer();

      holdActive();
      terminate(onReleased);

      releaseFirst();
      expect(heldOperations.value.size).toBe(1);
      expect(vi.getTimerCount()).toBe(1);

      releaseSecond();
      expect(heldOperations.value.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      vi.advanceTimersByTime(OPERATION_DISPLAY_HOLD_MS);
      expect(onReleased).not.toHaveBeenCalled();
    });

    it('counts a repeated release once', () => {
      const store = useOperationDisplayHoldStore();
      const heldOperations = store.getHeldOperationsRef();
      const releaseFirst = store.registerConsumer();
      store.registerConsumer();
      holdActive();

      releaseFirst();
      releaseFirst();

      expect(heldOperations.value.size).toBe(1);
    });

    it('follows the mounted views that use the composable', () => {
      const store = useOperationDisplayHoldStore();
      const heldOperations = store.getHeldOperationsRef();
      const first = mountConsumer();
      const second = mountConsumer();
      holdActive();

      first.unmount();
      expect(heldOperations.value.size).toBe(1);

      second.unmount();
      expect(heldOperations.value.size).toBe(0);
    });

    it('does not register consumers outside a component', () => {
      const store = useOperationDisplayHoldStore();
      const heldOperations = store.getHeldOperationsRef();
      useOperationDisplayHold();
      holdActive();

      const view = mountConsumer();
      view.unmount();

      expect(heldOperations.value.size).toBe(0);
    });

    it('starts a new session after every consumer has gone', () => {
      const store = useOperationDisplayHoldStore();
      const heldOperations = store.getHeldOperationsRef();
      mountConsumer().unmount();

      const view = mountConsumer();
      holdActive();
      expect(heldOperations.value.size).toBe(1);
      view.unmount();
      expect(heldOperations.value.size).toBe(0);
    });
  });
});
