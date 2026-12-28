import { watch } from 'vue';
import type { HoldSourceContainer } from '@/composables/useOperationDisplayHold';
import type { Container, ContainerUpdateOperation } from '@/types/container';

function makeOperation(
  overrides: Partial<ContainerUpdateOperation> = {},
): ContainerUpdateOperation {
  return {
    id: 'op-1',
    status: 'in-progress',
    phase: 'pulling',
    updatedAt: '2026-04-13T12:00:00.000Z',
    ...overrides,
  };
}

function makeContainer(overrides: Partial<Container> = {}): Container {
  return {
    id: 'c1',
    identityKey: 'key-1',
    name: 'web',
    image: 'nginx:latest',
    icon: '',
    currentTag: 'latest',
    newTag: '1.0.0',
    isDigestPinned: false,
    status: 'running',
    registry: 'dockerhub',
    updateKind: 'minor',
    bouncer: 'safe',
    server: 'local',
    details: { ports: [], volumes: [], env: [], labels: [] },
    ...overrides,
  };
}

function makeSource(overrides: Partial<HoldSourceContainer> = {}): HoldSourceContainer {
  return {
    id: 'c1',
    identityKey: 'key-1',
    name: 'web',
    status: 'running',
    updateKind: 'minor',
    newTag: '1.0.0',
    currentTag: 'latest',
    image: 'nginx:latest',
    ...overrides,
  };
}

const ROW = { id: 'c1', name: 'web' };

async function loadModule() {
  vi.resetModules();
  // The hold lives in a pinia store, so each fresh module graph gets a fresh pinia.
  const { createPinia, setActivePinia } = await import('pinia');
  setActivePinia(createPinia());
  const mod = await import('@/composables/useOperationDisplayHold');
  return { mod, hold: mod.useOperationDisplayHold() };
}

describe('useOperationDisplayHold mutation pins', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-13T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('target matching', () => {
    it('treats an empty id as no id and falls back to the container name', async () => {
      const { hold } = await loadModule();
      const operation = makeOperation();
      hold.holdOperationDisplay({
        operationId: operation.id,
        operation,
        containerId: 'c1',
        containerName: 'web',
      });

      expect(hold.getDisplayUpdateOperation({ id: '', name: 'web' })).toBe(operation);
    });

    it('does not throw for a target whose identityKey is present but undefined', async () => {
      const { hold } = await loadModule();
      const operation = makeOperation();
      hold.holdOperationDisplay({
        operationId: operation.id,
        operation,
        containerName: 'web',
      });

      expect(
        hold.getDisplayUpdateOperation({ id: 'other', name: 'web', identityKey: undefined }),
      ).toBe(operation);
    });

    it('does not throw for a target whose containerName is present but undefined', async () => {
      const { hold } = await loadModule();
      const operation = makeOperation();
      hold.holdOperationDisplay({ operationId: operation.id, operation, containerName: 'web' });

      expect(
        hold.findMatchingOperationIds({ containerId: 'other', containerName: undefined }),
      ).toEqual([]);
      expect(hold.findMatchingOperationIds({ containerId: 'other' })).toEqual([]);
    });

    it('does not fall back to the name when both sides carry a different identityKey', async () => {
      const { hold } = await loadModule();
      const operation = makeOperation();
      hold.holdOperationDisplay({
        operationId: operation.id,
        operation,
        identityKey: 'key-b',
        containerName: 'web',
      });

      expect(
        hold.getDisplayUpdateOperation({ id: 'other', name: 'web', identityKey: 'key-a' }),
      ).toBeUndefined();
      expect(
        hold.getDisplayUpdateOperation({ id: 'other', name: 'web', identityKey: 'key-b' }),
      ).toBe(operation);
    });

    it('skips an empty name and uses containerName instead', async () => {
      const { hold } = await loadModule();
      const operation = makeOperation();
      hold.holdOperationDisplay({ operationId: operation.id, operation, containerName: 'web' });

      expect(
        hold.getDisplayUpdateOperation({ id: '', name: '', containerName: 'web' } as never),
      ).toBe(operation);
    });
  });

  describe('hold lifetime', () => {
    it('stops reporting a hold at exactly its displayUntil', async () => {
      const { mod, hold } = await loadModule();
      const operation = makeOperation();
      const now = Date.now();
      hold.holdOperationDisplay({
        operationId: operation.id,
        operation,
        containerId: 'c1',
        now: now - mod.OPERATION_ACTIVE_HOLD_MS,
      });

      expect(hold.getDisplayUpdateOperation(ROW)).toBeUndefined();

      hold.holdOperationDisplay({
        operationId: operation.id,
        operation,
        containerId: 'c1',
        now: now - mod.OPERATION_ACTIVE_HOLD_MS + 1,
      });

      expect(hold.getDisplayUpdateOperation({ id: 'c1', name: 'x' })).toBe(operation);
    });

    it('stops projecting a hold at exactly its displayUntil', async () => {
      const { mod, hold } = await loadModule();
      const container = makeContainer({ status: 'stopped' });
      const snapshot = { ...makeSource(), imageCreated: undefined, updateDetectedAt: undefined };
      const now = Date.now();
      hold.holdOperationDisplay({
        operationId: 'op-1',
        operation: makeOperation(),
        containerId: container.id,
        sortSnapshot: snapshot,
        now: now - mod.OPERATION_ACTIVE_HOLD_MS,
      });

      expect(hold.projectContainerDisplayState(container)).toBe(container);

      hold.holdOperationDisplay({
        operationId: 'op-1',
        operation: makeOperation(),
        containerId: container.id,
        sortSnapshot: snapshot,
        now: now - mod.OPERATION_ACTIVE_HOLD_MS + 1,
      });

      expect(hold.projectContainerDisplayState(container).status).toBe('running');
    });

    it('keeps the tracked identity and name when a hold is renewed without them', async () => {
      const { hold } = await loadModule();
      const operation = makeOperation();
      hold.holdOperationDisplay({
        operationId: operation.id,
        operation,
        containerId: 'c1',
        identityKey: 'key-1',
        containerName: 'web',
      });

      hold.holdOperationDisplay({ operationId: operation.id, operation, containerId: 'c1' });
      expect(hold.heldOperations.value.get(operation.id)).toMatchObject({
        identityKey: 'key-1',
        containerName: 'web',
      });

      hold.holdOperationDisplay({
        operationId: operation.id,
        operation,
        containerId: 'c1',
        identityKey: '',
        containerName: '',
      });
      expect(hold.heldOperations.value.get(operation.id)).toMatchObject({
        identityKey: 'key-1',
        containerName: 'web',
      });

      hold.holdOperationDisplay({
        operationId: operation.id,
        operation,
        containerId: 'c1',
        identityKey: 'key-2',
        containerName: 'api',
      });
      expect(hold.heldOperations.value.get(operation.id)).toMatchObject({
        identityKey: 'key-2',
        containerName: 'api',
      });
    });
  });

  describe('release scheduling', () => {
    it('reports that nothing was scheduled when no hold matches', async () => {
      const { hold } = await loadModule();

      expect(hold.scheduleHeldOperationRelease({ operationId: 'missing', containerId: 'x' })).toBe(
        false,
      );
    });

    it('anchors the settle window on the supplied clock, not the wall clock', async () => {
      const { mod, hold } = await loadModule();
      hold.holdOperationDisplay({
        operationId: 'op-1',
        operation: makeOperation(),
        containerId: 'c1',
      });

      hold.scheduleHeldOperationRelease({ operationId: 'op-1', now: 5_000_000 });

      expect(hold.heldOperations.value.get('op-1')?.displayUntil).toBe(
        5_000_000 + mod.OPERATION_DISPLAY_HOLD_MS,
      );
    });

    it('keeps the tracked container name when the release has none or an empty one', async () => {
      const { hold } = await loadModule();
      hold.holdOperationDisplay({
        operationId: 'op-1',
        operation: makeOperation(),
        containerId: 'c1',
        containerName: 'web',
      });

      hold.scheduleHeldOperationRelease({ operationId: 'op-1', containerId: 'c1' });
      expect(hold.heldOperations.value.get('op-1')?.containerName).toBe('web');

      hold.scheduleHeldOperationRelease({ operationId: 'op-1', containerName: '' });
      expect(hold.heldOperations.value.get('op-1')?.containerName).toBe('web');

      hold.scheduleHeldOperationRelease({ operationId: 'op-1', containerName: 'renamed' });
      expect(hold.heldOperations.value.get('op-1')?.containerName).toBe('renamed');
    });

    it('rebinds the identityKey only when the release carries a non-empty one', async () => {
      const { hold } = await loadModule();
      hold.holdOperationDisplay({
        operationId: 'op-1',
        operation: makeOperation(),
        containerId: 'c1',
        identityKey: 'key-old',
      });

      const emptyKeyRelease = { operationId: 'op-1', identityKey: '' };
      hold.scheduleHeldOperationRelease(emptyKeyRelease);
      expect(hold.heldOperations.value.get('op-1')?.identityKey).toBe('key-old');

      const newKeyRelease = { operationId: 'op-1', identityKey: 'key-new' };
      hold.scheduleHeldOperationRelease(newKeyRelease);
      expect(hold.heldOperations.value.get('op-1')?.identityKey).toBe('key-new');
    });
  });

  describe('projectContainerDisplayState', () => {
    const snapshot = {
      status: 'running' as Container['status'],
      updateKind: 'minor' as Container['updateKind'],
      newTag: '1.0.0',
      currentTag: 'latest',
      image: 'nginx:latest',
      imageCreated: undefined,
      updateDetectedAt: undefined,
    };

    async function holdWithSnapshot() {
      const loaded = await loadModule();
      loaded.hold.holdOperationDisplay({
        operationId: 'op-1',
        operation: makeOperation(),
        containerId: 'c1',
        sortSnapshot: snapshot,
      });
      return loaded.hold;
    }

    it.each([
      ['status', { status: 'stopped' }],
      ['updateKind', { updateKind: 'major' }],
      ['newTag', { newTag: '2.0.0' }],
      ['currentTag', { currentTag: '1.0.0' }],
      ['image', { image: 'nginx:2' }],
      ['imageCreated', { imageCreated: '2026-04-01T00:00:00.000Z' }],
      ['updateDetectedAt', { updateDetectedAt: '2026-04-02T00:00:00.000Z' }],
    ] as const)('restores the whole sort snapshot when only %s changed', async (_field, change) => {
      const hold = await holdWithSnapshot();
      const container = makeContainer(change as Partial<Container>);

      const projected = hold.projectContainerDisplayState(container);

      expect(projected).toEqual({ ...container, ...snapshot });
      expect(projected).not.toBe(container);
    });

    it('returns an untouched copy and injects no sort keys when nothing differs', async () => {
      const hold = await holdWithSnapshot();
      const container = makeContainer();

      const projected = hold.projectContainerDisplayState(container);

      expect(projected).toStrictEqual({ ...container });
      expect(Object.keys(projected)).not.toContain('imageCreated');
      expect(Object.keys(projected)).not.toContain('updateDetectedAt');
    });

    it('returns a copy without sort fields when the hold has no snapshot', async () => {
      const { hold } = await loadModule();
      hold.holdOperationDisplay({
        operationId: 'op-1',
        operation: makeOperation(),
        containerId: 'c1',
      });
      const container = makeContainer({ status: 'stopped' });

      expect(hold.projectContainerDisplayState(container)).toStrictEqual({ ...container });
    });
  });

  describe('clearAllOperationDisplayHolds', () => {
    it('does not notify subscribers when there is nothing to clear', async () => {
      const { hold } = await loadModule();
      const onChange = vi.fn();
      const stop = watch(hold.heldOperations, onChange, { flush: 'sync' });

      hold.clearAllOperationDisplayHolds();
      expect(onChange).not.toHaveBeenCalled();

      hold.holdOperationDisplay({
        operationId: 'op-1',
        operation: makeOperation(),
        containerId: 'c1',
      });
      onChange.mockClear();
      hold.clearAllOperationDisplayHolds();

      expect(onChange).toHaveBeenCalledTimes(1);
      expect(hold.heldOperations.value.size).toBe(0);
      stop();
    });
  });

  describe('reconcileHoldsAgainstContainers', () => {
    const inactive = () => false;

    it('resolves the first container when several share an identityKey', async () => {
      const { hold } = await loadModule();
      hold.holdOperationDisplay({
        operationId: 'op-1',
        operation: makeOperation(),
        identityKey: 'shared',
        containerName: 'gone',
      });
      const onTerminalResolved = vi.fn();

      hold.reconcileHoldsAgainstContainers(
        [
          { id: 'first', identityKey: 'shared', name: 'a' },
          { id: 'second', identityKey: 'shared', name: 'b' },
        ],
        undefined,
        onTerminalResolved,
        (container) => container.id === 'first',
      );

      expect(onTerminalResolved).not.toHaveBeenCalled();
      expect(hold.heldOperations.value.get('op-1')?.displayUntil).toBeGreaterThan(
        Date.now() + 60_000,
      );
    });

    it('still resolves a hold when only one of its tracked ids is in the list', async () => {
      const { hold } = await loadModule();
      hold.holdOperationDisplay({
        operationId: 'op-1',
        operation: makeOperation(),
        containerId: 'c1',
        newContainerId: 'c1-new',
      });
      const onTerminalResolved = vi.fn();

      hold.reconcileHoldsAgainstContainers(
        [{ id: 'c1', identityKey: 'k1', name: 'web' }],
        undefined,
        onTerminalResolved,
        inactive,
      );

      expect(onTerminalResolved).toHaveBeenCalledTimes(1);
    });

    it('prefers the earliest container among several tracked ids', async () => {
      const { hold } = await loadModule();
      hold.holdOperationDisplay({
        operationId: 'op-1',
        operation: makeOperation(),
        containerId: 'c-late',
        newContainerId: 'c-early',
      });
      const onTerminalResolved = vi.fn();

      hold.reconcileHoldsAgainstContainers(
        [
          { id: 'c-early', identityKey: 'k-early', name: 'a' },
          { id: 'other', identityKey: 'k-other', name: 'b' },
          { id: 'c-late', identityKey: 'k-late', name: 'c' },
        ],
        undefined,
        onTerminalResolved,
        (container) => container.id === 'c-late',
      );

      expect(onTerminalResolved).toHaveBeenCalledTimes(1);
    });

    it('still resolves by id when the tracked identityKey is not in the list', async () => {
      const { hold } = await loadModule();
      hold.holdOperationDisplay({
        operationId: 'op-1',
        operation: makeOperation(),
        containerId: 'c1',
        identityKey: 'key-not-listed',
      });
      const onTerminalResolved = vi.fn();

      hold.reconcileHoldsAgainstContainers(
        [{ id: 'c1', identityKey: 'key-1', name: 'web' }],
        undefined,
        onTerminalResolved,
        inactive,
      );

      expect(onTerminalResolved).toHaveBeenCalledTimes(1);
    });

    it('prefers the earliest container between an id match and an identityKey match', async () => {
      const { hold } = await loadModule();
      hold.holdOperationDisplay({
        operationId: 'op-1',
        operation: makeOperation(),
        containerId: 'c-late',
        identityKey: 'k-early',
      });
      const onTerminalResolved = vi.fn();

      hold.reconcileHoldsAgainstContainers(
        [
          { id: 'c-early', identityKey: 'k-early', name: 'a' },
          { id: 'c-late', identityKey: 'k-late', name: 'b' },
        ],
        undefined,
        onTerminalResolved,
        (container) => container.id === 'c-late',
      );

      expect(onTerminalResolved).toHaveBeenCalledTimes(1);
    });
  });

  describe('SSE payload parsing', () => {
    it('drops empty strings from a lifecycle payload', async () => {
      const { mod } = await loadModule();

      expect(
        mod.parseUpdateLifecycleSsePayload(
          {
            operationId: '',
            containerId: '',
            newContainerId: '',
            containerName: '',
            batchId: '',
            phase: '',
            error: '',
            rollbackReason: '',
          },
          'failed',
        ),
      ).toStrictEqual({
        operationId: undefined,
        containerId: undefined,
        newContainerId: undefined,
        containerName: undefined,
        batchId: undefined,
        status: 'failed',
        phase: 'failed',
        lastError: undefined,
        rollbackReason: undefined,
      });
    });

    it('maps a succeeded lifecycle event to succeeded even when a rollback reason is present', async () => {
      const { mod } = await loadModule();

      expect(
        mod.parseUpdateLifecycleSsePayload({ operationId: 'op-1' }, 'succeeded'),
      ).toMatchObject({
        status: 'succeeded',
        phase: 'succeeded',
      });
      expect(
        mod.parseUpdateLifecycleSsePayload(
          { operationId: 'op-1', rollbackReason: 'health-gate-failed' },
          'succeeded',
        ),
      ).toMatchObject({ status: 'succeeded' });
    });

    it('keeps a supplied phase and a failed lifecycle status', async () => {
      const { mod } = await loadModule();

      expect(
        mod.parseUpdateLifecycleSsePayload({ phase: 'health-gate', error: 'boom' }, 'failed'),
      ).toMatchObject({ status: 'failed', phase: 'health-gate', lastError: 'boom' });
      expect(
        mod.parseUpdateLifecycleSsePayload({ rollbackReason: 'health-gate-failed' }, 'failed'),
      ).toMatchObject({ status: 'rolled-back', phase: 'rolled-back' });
    });

    it.each([
      [0, undefined],
      [-1, undefined],
      [1.5, undefined],
      ['2', undefined],
      [1, 1],
      [7, 7],
    ])('parses queue counters %j as %j', async (value, expected) => {
      const { mod } = await loadModule();

      expect(
        mod.parseUpdateOperationSsePayload({
          status: 'queued',
          queuePosition: value,
          queueTotal: value,
        }),
      ).toMatchObject({ queuePosition: expected, queueTotal: expected });
    });
  });

  describe('applyUpdateOperationSseToHold', () => {
    it('reports no terminal and no scheduled release for active and unknown statuses', async () => {
      const { mod, hold } = await loadModule();
      const noRelease = { terminal: false, releaseScheduled: false };

      expect(
        mod.applyUpdateOperationSseToHold({
          parsed: { operationId: 'op-1', containerId: 'c1', status: 'in-progress' },
          resolveContainer: () => undefined,
        }),
      ).toStrictEqual(noRelease);

      expect(
        mod.applyUpdateOperationSseToHold({
          parsed: { operationId: 'op-1', containerId: 'c1', status: 'in-progress' },
          resolveContainer: () => makeSource(),
        }),
      ).toStrictEqual(noRelease);
      expect(hold.getDisplayUpdateOperation(ROW)?.id).toBe('op-1');

      expect(
        mod.applyUpdateOperationSseToHold({
          parsed: {
            operationId: 'op-1',
            containerId: 'c1',
            status: 'unrecognised' as never,
          },
          resolveContainer: () => makeSource(),
        }),
      ).toStrictEqual(noRelease);
      expect(hold.getDisplayUpdateOperation(ROW)).toBeUndefined();
    });

    it('carries batch and queue fields over from the same operation only', async () => {
      const { mod, hold } = await loadModule();
      const previous = makeOperation({
        id: 'op-1',
        phase: 'health-gate',
        batchId: 'batch-1',
        queuePosition: 2,
        queueTotal: 5,
      });

      mod.applyUpdateOperationSseToHold({
        parsed: { operationId: 'op-1', containerId: 'c1', status: 'in-progress' },
        resolveContainer: () => makeSource(),
        resolvePreviousOperation: () => previous,
      });

      expect(hold.getDisplayUpdateOperation(ROW)).toMatchObject({
        id: 'op-1',
        batchId: 'batch-1',
        queuePosition: 2,
        queueTotal: 5,
        phase: 'health-gate',
        status: 'in-progress',
      });

      hold.clearAllOperationDisplayHolds();
      mod.applyUpdateOperationSseToHold({
        parsed: { operationId: 'op-2', containerId: 'c1', status: 'in-progress' },
        resolveContainer: () => makeSource(),
        resolvePreviousOperation: () => previous,
      });

      const next = hold.getDisplayUpdateOperation(ROW);
      expect(next?.id).toBe('op-2');
      expect(next?.batchId).toBeUndefined();
      expect(next?.queuePosition).toBeUndefined();
      expect(next?.phase).toBe('pulling');
    });

    it('uses a valid reported phase and falls back by status otherwise', async () => {
      const { mod, hold } = await loadModule();
      const apply = (status: 'queued' | 'in-progress', phase: unknown) => {
        hold.clearAllOperationDisplayHolds();
        mod.applyUpdateOperationSseToHold({
          parsed: { operationId: 'op-1', containerId: 'c1', status, phase },
          resolveContainer: () => makeSource(),
        });
        return hold.getDisplayUpdateOperation(ROW)?.phase;
      };

      expect(apply('in-progress', 'scanning')).toBe('scanning');
      expect(apply('in-progress', 'bogus')).toBe('pulling');
      expect(apply('queued', 'bogus')).toBe('queued');
      expect(apply('queued', 'scanning')).toBe('queued');
    });

    it('treats skipped-dependency as terminal and releases its hold', async () => {
      const { mod, hold } = await loadModule();
      expect(
        mod.applyUpdateOperationSseToHold({
          parsed: { operationId: 'op-1', containerId: 'c1', status: 'skipped-dependency' },
          resolveContainer: () => makeSource(),
        }),
      ).toStrictEqual({ terminal: true, releaseScheduled: false });

      mod.applyUpdateOperationSseToHold({
        parsed: { operationId: 'op-1', containerId: 'c1', status: 'in-progress' },
        resolveContainer: () => makeSource(),
      });
      const onHoldReleased = vi.fn();

      expect(
        mod.applyUpdateOperationSseToHold({
          parsed: { operationId: 'op-1', containerId: 'c1', status: 'skipped-dependency' },
          resolveContainer: () => makeSource(),
          onHoldReleased,
        }),
      ).toStrictEqual({ terminal: true, releaseScheduled: true });

      vi.advanceTimersByTime(mod.OPERATION_DISPLAY_HOLD_MS);
      expect(onHoldReleased).toHaveBeenCalledTimes(1);
      expect(hold.getDisplayUpdateOperation(ROW)).toBeUndefined();
    });

    it('names the terminal event after the row, then the event, then a generic label', async () => {
      const { mod } = await loadModule();
      const names: string[] = [];
      const run = (container: HoldSourceContainer | undefined, containerName?: string) =>
        mod.applyUpdateOperationSseToHold({
          parsed: { operationId: 'op-1', containerId: 'c1', containerName, status: 'succeeded' },
          resolveContainer: () => container,
          onTerminalEvent: ({ name }) => names.push(name),
        });

      run(makeSource({ name: 'row-name' }), 'event-name');
      run(makeSource({ name: '' }), 'event-name');
      run(undefined, 'event-name');
      run(undefined, undefined);

      expect(names).toEqual(['row-name', 'event-name', 'event-name', 'container']);
    });
  });
});
