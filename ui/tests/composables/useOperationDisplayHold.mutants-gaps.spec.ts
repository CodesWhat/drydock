const { vueState, registerConsumer } = vi.hoisted(() => ({
  vueState: {
    instance: undefined as unknown,
    mounted: [] as Array<() => void>,
    unmounted: [] as Array<() => void>,
  },
  registerConsumer: vi.fn(),
}));

vi.mock('vue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue')>()),
  getCurrentInstance: () => vueState.instance,
  onMounted: (callback: () => void) => {
    vueState.mounted.push(callback);
  },
  onUnmounted: (callback: () => void) => {
    vueState.unmounted.push(callback);
  },
}));

vi.mock('@/stores/operationDisplayHold', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/operationDisplayHold')>()),
  useOperationDisplayHoldStore: () => ({
    registerConsumer,
    getHeldOperationsRef: vi.fn(),
  }),
}));

import {
  parseUpdateLifecycleSsePayload,
  parseUpdateOperationSsePayload,
  useOperationDisplayHold,
} from '@/composables/useOperationDisplayHold';

beforeEach(() => {
  vueState.instance = undefined;
  vueState.mounted.length = 0;
  vueState.unmounted.length = 0;
  registerConsumer.mockReset();
});

describe('parseUpdateOperationSsePayload', () => {
  it('rejects a function payload even when it carries a valid status property', () => {
    const payload = Object.assign(() => undefined, { status: 'in-progress' });

    expect(parseUpdateOperationSsePayload(payload)).toBeUndefined();
  });
});

describe('parseUpdateLifecycleSsePayload', () => {
  it.each([null, undefined, 'failed', 3])(
    'returns nothing for the non-object payload %j',
    (raw) => {
      expect(parseUpdateLifecycleSsePayload(raw, 'failed')).toBeUndefined();
    },
  );
});

describe('useOperationDisplayHold consumer registration', () => {
  it('registers no lifecycle hooks outside a component', () => {
    useOperationDisplayHold();

    expect(vueState.mounted).toHaveLength(0);
    expect(vueState.unmounted).toHaveLength(0);
  });

  it('releases the consumer once on unmount and tolerates an unmount that never mounted', () => {
    const release = vi.fn();
    registerConsumer.mockReturnValue(release);
    vueState.instance = {};

    useOperationDisplayHold();

    expect(vueState.mounted).toHaveLength(1);
    expect(vueState.unmounted).toHaveLength(1);

    // Unmounting before the mounted hook ran has nothing to release.
    expect(() => vueState.unmounted[0]()).not.toThrow();
    expect(release).not.toHaveBeenCalled();

    vueState.mounted[0]();
    expect(registerConsumer).toHaveBeenCalledTimes(1);

    vueState.unmounted[0]();
    expect(release).toHaveBeenCalledTimes(1);

    // The handle is cleared, so a second unmount does not release again.
    vueState.unmounted[0]();
    expect(release).toHaveBeenCalledTimes(1);
  });
});
