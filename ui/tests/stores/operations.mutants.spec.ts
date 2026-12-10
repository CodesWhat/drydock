import { createPinia, setActivePinia } from 'pinia';
import { watch } from 'vue';
import { useOperationDisplayHold } from '@/composables/useOperationDisplayHold';
import { useEventStreamStore } from '@/stores/eventStream';
import { useOperationStore } from '@/stores/operations';

const RETENTION_MS = 30 * 60 * 1000;

function listRow(overrides: Record<string, unknown> = {}, operation?: Record<string, unknown>) {
  return {
    id: 'c1',
    name: 'web',
    watcher: 'local',
    ...(operation === undefined
      ? {}
      : {
          updateOperation: {
            id: 'op-1',
            status: 'in-progress',
            phase: 'pulling',
            updatedAt: '2026-04-01T12:00:00.000Z',
            ...operation,
          },
        }),
    ...overrides,
  };
}

function startedStore() {
  const store = useOperationStore();
  const eventStream = useEventStreamStore();
  store.start();
  return { store, eventStream };
}

function keysOf(value: object): string[] {
  return Object.keys(value).sort();
}

describe('operations store mutation pins', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    useOperationDisplayHold().clearAllOperationDisplayHolds();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('registers under the operations store id', () => {
    expect(useOperationStore().$id).toBe('operations');
  });

  describe('operation-changed payload normalisation', () => {
    it('treats empty-string optional fields as absent', () => {
      const { store, eventStream } = startedStore();

      eventStream.publish('update-operation-changed', {
        operationId: 'op-1',
        containerName: '',
        containerId: '',
        newContainerId: '',
        batchId: '',
        status: 'queued',
      });

      const op = store.byId['op-1'];
      expect(op.containerName).toBeUndefined();
      expect(op.containerId).toBeUndefined();
      expect(op.newContainerId).toBeUndefined();
      expect(op.batchId).toBeUndefined();
      store.stop();
    });
  });

  describe('update-applied payload normalisation', () => {
    const base = {
      operationId: 'op-1',
      containerId: 'c1',
      containerName: 'web',
      batchId: 'batch-1',
      timestamp: '2026-04-29T12:00:00.000Z',
    };

    it('keeps the server timestamp and the batch id', () => {
      const { store, eventStream } = startedStore();

      eventStream.publish('update-applied', base);

      expect(store.byId['op-1']).toMatchObject({
        status: 'succeeded',
        phase: 'succeeded',
        batchId: 'batch-1',
        completedAt: '2026-04-29T12:00:00.000Z',
        updatedAt: '2026-04-29T12:00:00.000Z',
      });
      store.stop();
    });

    it('stamps the receipt time when the payload has no timestamp', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-05-01T08:30:00.000Z'));
      const { store, eventStream } = startedStore();

      eventStream.publish('update-applied', { ...base, timestamp: undefined });
      eventStream.publish('update-applied', { ...base, operationId: 'op-2', timestamp: '' });

      expect(store.byId['op-1'].completedAt).toBe('2026-05-01T08:30:00.000Z');
      expect(store.byId['op-1'].updatedAt).toBe('2026-05-01T08:30:00.000Z');
      expect(store.byId['op-2'].completedAt).toBe('2026-05-01T08:30:00.000Z');
      store.stop();
    });

    it.each(['operationId', 'containerName', 'containerId'])(
      'ignores a payload with no %s',
      (field) => {
        const { store, eventStream } = startedStore();

        eventStream.publish('update-applied', { ...base, [field]: undefined });

        expect(Object.keys(store.byId)).toEqual([]);
        store.stop();
      },
    );
  });

  describe('update-failed payload normalisation', () => {
    const base = {
      operationId: 'op-1',
      containerId: 'c1',
      containerName: 'web',
      error: 'pull failed',
      phase: 'rollback-failed',
      batchId: 'batch-1',
      timestamp: '2026-04-29T12:00:00.000Z',
    };

    it('keeps a valid failure phase, the server timestamp and the batch id', () => {
      const { store, eventStream } = startedStore();

      eventStream.publish('update-failed', base);

      expect(store.byId['op-1']).toMatchObject({
        status: 'failed',
        phase: 'rollback-failed',
        error: 'pull failed',
        batchId: 'batch-1',
        completedAt: '2026-04-29T12:00:00.000Z',
        updatedAt: '2026-04-29T12:00:00.000Z',
      });
      store.stop();
    });

    it('falls back to the failed phase for an unknown or missing phase', () => {
      const { store, eventStream } = startedStore();

      eventStream.publish('update-failed', { ...base, phase: 'bogus' });
      eventStream.publish('update-failed', { ...base, operationId: 'op-2', phase: undefined });

      expect(store.byId['op-1'].phase).toBe('failed');
      expect(store.byId['op-2'].phase).toBe('failed');
      store.stop();
    });

    it('stamps the receipt time when the payload has no timestamp', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-05-01T08:30:00.000Z'));
      const { store, eventStream } = startedStore();

      eventStream.publish('update-failed', { ...base, timestamp: undefined });

      expect(store.byId['op-1'].completedAt).toBe('2026-05-01T08:30:00.000Z');
      store.stop();
    });

    it.each(['operationId', 'containerName', 'containerId', 'error'])(
      'ignores a payload with no %s',
      (field) => {
        const { store, eventStream } = startedStore();

        eventStream.publish('update-failed', { ...base, [field]: undefined });

        expect(Object.keys(store.byId)).toEqual([]);
        store.stop();
      },
    );
  });

  describe('batch-update-completed payload normalisation', () => {
    it('keeps only well-formed items and maps every non-succeeded status to failed', () => {
      const { store, eventStream } = startedStore();

      eventStream.publish('batch-update-completed', {
        batchId: 'batch-1',
        total: 5,
        succeeded: 1,
        failed: 2,
        durationMs: 10,
        timestamp: '2026-04-29T12:00:00.000Z',
        items: [
          { operationId: 'o1', containerId: 'c1', containerName: 'a', status: 'succeeded' },
          { operationId: 'o2', containerId: 'c2', containerName: 'b', status: 'failed' },
          { operationId: 'o3', containerId: 'c3', containerName: 'c', status: 'rolled-back' },
          { operationId: 'o4' },
          { containerId: 'c5', containerName: 'e', status: 'succeeded' },
          { operationId: '', containerId: 'c6', containerName: 'f', status: 'succeeded' },
          null,
          'not-an-item',
          42,
          ['o9'],
        ],
      });

      expect(keysOf(store.byId)).toEqual(['o1', 'o2', 'o3', 'o4']);
      expect(store.byId.o1).toMatchObject({
        status: 'succeeded',
        phase: 'succeeded',
        containerId: 'c1',
        containerName: 'a',
        batchId: 'batch-1',
        completedAt: '2026-04-29T12:00:00.000Z',
      });
      expect(store.byId.o2.status).toBe('failed');
      expect(store.byId.o3.status).toBe('failed');
      expect(store.byId.o3.phase).toBe('failed');
      // Missing identity fields normalise to empty strings, which upsert as absent ids.
      expect(store.byId.o4.status).toBe('failed');
      expect(store.byId.o4.containerId).toBe('');
      expect(store.byId.o4.containerName).toBe('');
      expect(store.batchSummaries['batch-1']).toMatchObject({ total: 5, succeeded: 1, failed: 2 });
      store.stop();
    });

    it('stamps the receipt time when the batch payload has no timestamp', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-05-01T08:30:00.000Z'));
      const { store, eventStream } = startedStore();

      eventStream.publish('batch-update-completed', {
        batchId: 'batch-1',
        items: [{ operationId: 'o1', containerId: 'c1', containerName: 'a', status: 'succeeded' }],
      });

      expect(store.byId.o1.completedAt).toBe('2026-05-01T08:30:00.000Z');
      expect(store.batchSummaries['batch-1']).toMatchObject({
        total: 1,
        succeeded: 0,
        failed: 0,
      });
      store.stop();
    });
  });

  describe('failed updates keep their batch', () => {
    it('carries the batch id from update-failed onto a fresh operation', () => {
      const store = useOperationStore();

      store.applyUpdateFailed({
        operationId: 'op-1',
        containerId: 'c1',
        containerName: 'web',
        error: 'boom',
        phase: 'failed',
        batchId: 'batch-1',
        timestamp: '2026-04-29T12:00:00.000Z',
      });

      expect(store.byId['op-1'].batchId).toBe('batch-1');
      expect(store.getBatchProgress('batch-1')).toMatchObject({ total: 1, failed: 1 });
    });
  });

  describe('container index', () => {
    it('indexes nothing under an undefined key for operations without container ids', () => {
      const store = useOperationStore();
      store.applyOperationChanged({
        operationId: 'only-id',
        status: 'in-progress',
        phase: 'pulling',
      });
      store.applyOperationChanged({
        operationId: 'with-container',
        containerId: 'c1',
        status: 'in-progress',
        phase: 'pulling',
      });
      store.applyOperationChanged({
        operationId: 'with-new-container',
        newContainerId: 'c2',
        status: 'in-progress',
        phase: 'pulling',
      });

      expect(store.getOperationByContainerId(undefined as unknown as string)).toBeUndefined();
      expect(store.getOperationByContainerId('c1')?.operationId).toBe('with-container');
      expect(store.getOperationByContainerId('c2')?.operationId).toBe('with-new-container');
    });

    it('does not index an operation without container ids for a lone-container lookup', () => {
      const store = useOperationStore();
      store.applyOperationChanged({
        operationId: 'with-container',
        containerId: 'c1',
        status: 'in-progress',
        phase: 'pulling',
      });

      expect(store.getOperationByContainerId(undefined as unknown as string)).toBeUndefined();

      store.applyOperationChanged({
        operationId: 'with-new-container',
        newContainerId: 'c2',
        status: 'queued',
        phase: 'queued',
      });
      expect(store.getOperationByContainerId(undefined as unknown as string)).toBeUndefined();
    });

    it('does not drop a container entry that a newer operation took over when the older one finishes', () => {
      const store = useOperationStore();
      store.applyOperationChanged({
        operationId: 'op-old',
        containerId: 'c1',
        containerName: 'web',
        status: 'in-progress',
        phase: 'pulling',
      });
      store.applyOperationChanged({
        operationId: 'op-new',
        containerId: 'c1',
        containerName: 'web',
        status: 'queued',
        phase: 'queued',
      });
      expect(store.getOperationByContainerId('c1')?.operationId).toBe('op-new');

      store.applyUpdateApplied({
        operationId: 'op-old',
        containerId: 'c1',
        containerName: 'web',
        batchId: null,
        timestamp: '2026-04-29T12:00:00.000Z',
      });

      expect(store.getOperationByContainerId('c1')?.operationId).toBe('op-new');
    });
  });

  describe('identity key index', () => {
    function seedActive(rowOverrides: Record<string, unknown> = {}, opId = 'op-1') {
      const store = useOperationStore();
      store.seedFromContainerList([listRow(rowOverrides, { id: opId })], Date.now());
      return store;
    }

    it('unindexes the identity key when its operation reaches a terminal status', () => {
      const store = seedActive();
      expect(store.getOperationByIdentityKey('::local::web')?.operationId).toBe('op-1');

      store.applyUpdateApplied({
        operationId: 'op-1',
        containerId: 'c1',
        containerName: 'web',
        batchId: null,
        timestamp: '2026-04-29T12:00:00.000Z',
      });

      expect(store.byId['op-1'].status).toBe('succeeded');
      expect(store.getOperationByIdentityKey('::local::web')).toBeUndefined();
    });

    it('keeps an identity key that a different operation now owns when the older one finishes', () => {
      const store = seedActive({ id: 'c1' }, 'op-a');
      store.seedFromContainerList([listRow({ id: 'c2' }, { id: 'op-b' })], Date.now());
      expect(store.getOperationByIdentityKey('::local::web')?.operationId).toBe('op-b');

      store.applyUpdateApplied({
        operationId: 'op-a',
        containerId: 'c1',
        containerName: 'web',
        batchId: null,
        timestamp: '2026-04-29T12:00:00.000Z',
      });

      expect(store.getOperationByIdentityKey('::local::web')?.operationId).toBe('op-b');
    });

    it('never indexes a terminal operation by identity key', () => {
      const store = seedActive();
      store.applyUpdateFailed({
        operationId: 'op-1',
        containerId: 'c1',
        containerName: 'web',
        error: 'boom',
        phase: 'failed',
        batchId: null,
        timestamp: '2026-04-29T12:00:00.000Z',
      });

      expect(store.getOperationByIdentityKey('::local::web')).toBeUndefined();
      expect(
        store.getOperationForContainer({ id: 'zzz', identityKey: '::local::web' }),
      ).toBeUndefined();
    });
  });

  describe('list alias index', () => {
    function aliasedStore() {
      const store = useOperationStore();
      store.applyOperationChanged({
        operationId: 'op-1',
        containerId: 'old',
        containerName: 'web',
        status: 'in-progress',
        phase: 'pulling',
      });
      store.seedFromContainerList([listRow({ id: 'new' }, { id: 'op-1' })], Date.now());
      expect(store.getOperationByListAlias('new')?.operationId).toBe('op-1');
      return store;
    }

    it('keeps an alias while its operation stays active', () => {
      const store = aliasedStore();

      store.applyOperationChanged({
        operationId: 'op-1',
        containerId: 'old',
        containerName: 'web',
        status: 'in-progress',
        phase: 'scanning',
      });

      expect(store.getOperationByListAlias('new')?.operationId).toBe('op-1');
      expect(store.getOperationForContainer({ id: 'new' })?.id).toBe('op-1');
    });

    it('drops the alias when its operation finishes', () => {
      const store = aliasedStore();

      store.applyUpdateApplied({
        operationId: 'op-1',
        containerId: 'old',
        containerName: 'web',
        batchId: null,
        timestamp: '2026-04-29T12:00:00.000Z',
      });

      expect(store.getOperationByListAlias('new')).toBeUndefined();
    });

    it('accepts a terminal event for an unknown operation while aliases exist', () => {
      const store = aliasedStore();

      expect(() =>
        store.applyUpdateApplied({
          operationId: 'op-unknown',
          containerId: 'c9',
          containerName: 'db',
          batchId: null,
          timestamp: '2026-04-29T12:00:00.000Z',
        }),
      ).not.toThrow();

      expect(store.byId['op-unknown'].status).toBe('succeeded');
      expect(store.getOperationByListAlias('new')?.operationId).toBe('op-1');
    });

    it('does not alias a row that has no container id', () => {
      const store = useOperationStore();
      store.applyOperationChanged({
        operationId: 'op-1',
        containerId: 'old',
        containerName: 'web',
        status: 'in-progress',
        phase: 'pulling',
      });

      store.seedFromContainerList([listRow({ id: undefined }, { id: 'op-1' })], Date.now());

      expect(store.getOperationByListAlias(undefined as unknown as string)).toBeUndefined();
    });

    it('does not alias a row whose id the operation already owns', () => {
      const store = useOperationStore();
      store.applyOperationChanged({
        operationId: 'op-1',
        containerId: 'c1',
        containerName: 'web',
        status: 'in-progress',
        phase: 'pulling',
      });

      store.seedFromContainerList([listRow({ id: 'c1' }, { id: 'op-1' })], Date.now());

      expect(store.getOperationByListAlias('c1')).toBeUndefined();
    });

    it('does not alias a row onto an operation that is already terminal', () => {
      const store = useOperationStore();
      store.applyOperationChanged({
        operationId: 'op-1',
        containerId: 'old',
        containerName: 'web',
        status: 'in-progress',
        phase: 'pulling',
      });
      store.applyUpdateApplied({
        operationId: 'op-1',
        containerId: 'old',
        containerName: 'web',
        batchId: null,
        timestamp: new Date().toISOString(),
      });

      store.seedFromContainerList([listRow({ id: 'new' }, { id: 'op-1' })], Date.now());

      expect(store.byId['op-1'].status).toBe('succeeded');
      expect(store.getOperationByListAlias('new')).toBeUndefined();
    });
  });

  describe('status transitions', () => {
    it('lets a repeat of the same terminal status update its phase', () => {
      const store = useOperationStore();
      store.applyUpdateFailed({
        operationId: 'op-1',
        containerId: 'c1',
        containerName: 'web',
        error: 'boom',
        phase: 'failed',
        batchId: null,
        timestamp: '2026-04-29T12:00:00.000Z',
      });

      store.applyOperationChanged({
        operationId: 'op-1',
        containerId: 'c1',
        containerName: 'web',
        status: 'failed',
        phase: 'rollback-failed',
      });

      expect(store.byId['op-1'].status).toBe('failed');
      expect(store.byId['op-1'].phase).toBe('rollback-failed');
    });

    it('keeps the first terminal status and phase when a different terminal status arrives', () => {
      const store = useOperationStore();
      store.applyUpdateApplied({
        operationId: 'op-1',
        containerId: 'c1',
        containerName: 'web',
        batchId: null,
        timestamp: '2026-04-29T12:00:00.000Z',
      });

      store.applyOperationChanged({
        operationId: 'op-1',
        containerId: 'c1',
        containerName: 'web',
        status: 'failed',
        phase: 'rollback-failed',
      });

      expect(store.byId['op-1'].status).toBe('succeeded');
      expect(store.byId['op-1'].phase).toBe('succeeded');
    });
  });

  describe('reactivity of no-op writes', () => {
    it('does not replace the operation map when removing an unknown operation', () => {
      const store = useOperationStore();
      store.applyOperationChanged({
        operationId: 'op-1',
        containerId: 'c1',
        status: 'queued',
        phase: 'queued',
      });
      const onChange = vi.fn();
      const stop = watch(() => store.byId, onChange, { flush: 'sync' });

      store.removeOperation('missing');
      expect(onChange).not.toHaveBeenCalled();

      store.removeOperation('op-1');
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(store.byId['op-1']).toBeUndefined();
      stop();
    });

    it('does not replace the display batches when clearing an unknown group', () => {
      const store = useOperationStore();
      store.captureDisplayBatch('group-1', 3);
      const onChange = vi.fn();
      const stop = watch(() => store.displayBatches, onChange, { flush: 'sync' });

      store.clearDisplayBatch('missing');
      expect(onChange).not.toHaveBeenCalled();

      store.clearDisplayBatch('group-1');
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(store.getDisplayBatch('group-1')).toBeUndefined();
      stop();
    });
  });

  describe('pruning terminal operations', () => {
    function finish(
      store: ReturnType<typeof useOperationStore>,
      opId: string,
      batchId: string | null,
    ) {
      store.applyUpdateApplied({
        operationId: opId,
        containerId: `c-${opId}`,
        containerName: opId,
        batchId,
        timestamp: '2026-04-29T12:00:00.000Z',
      });
    }

    const finishedAt = Date.parse('2026-04-29T12:00:00.000Z');

    it('keeps a terminal operation at exactly the retention age and drops it one ms later', () => {
      const store = useOperationStore();
      finish(store, 'op-1', null);

      store.pruneTerminalOperations(finishedAt + RETENTION_MS);
      expect(store.byId['op-1']).toBeDefined();

      store.pruneTerminalOperations(finishedAt + RETENTION_MS + 1);
      expect(store.byId['op-1']).toBeUndefined();
    });

    it('prunes a finished batch member even while an unrelated batch is active', () => {
      const store = useOperationStore();
      finish(store, 'op-done', 'batch-done');
      store.applyOperationChanged({
        operationId: 'op-live',
        containerId: 'c-live',
        containerName: 'live',
        batchId: 'batch-live',
        status: 'in-progress',
        phase: 'pulling',
      });

      store.pruneTerminalOperations(finishedAt + RETENTION_MS + 1);

      expect(store.byId['op-done']).toBeUndefined();
      expect(store.byId['op-live']).toBeDefined();
    });

    it('keeps a finished member while its own batch still has an active operation', () => {
      const store = useOperationStore();
      finish(store, 'op-done', 'batch-1');
      store.applyOperationChanged({
        operationId: 'op-live',
        containerId: 'c-live',
        containerName: 'live',
        batchId: 'batch-1',
        status: 'in-progress',
        phase: 'pulling',
      });

      store.pruneTerminalOperations(finishedAt + RETENTION_MS + 1);

      expect(store.byId['op-done']).toBeDefined();
    });
  });

  describe('seeding from the container list', () => {
    it('keeps an index entry last seen exactly when the list request started, and drops an older one', () => {
      vi.useFakeTimers();
      vi.setSystemTime(10_000);
      const store = useOperationStore();
      store.applyOperationChanged({
        operationId: 'op-1',
        containerId: 'c1',
        containerName: 'web',
        status: 'in-progress',
        phase: 'pulling',
      });

      store.seedFromContainerList([listRow()], 10_000);
      expect(store.getOperationByContainerId('c1')?.operationId).toBe('op-1');

      store.seedFromContainerList([listRow()], 10_001);
      expect(store.getOperationByContainerId('c1')).toBeUndefined();
    });

    it('lets a list fetched exactly at the last SSE touch only fill gaps, but a newer one advance the status', () => {
      vi.useFakeTimers();
      vi.setSystemTime(10_000);
      const store = useOperationStore();
      store.applyOperationChanged({
        operationId: 'op-1',
        containerId: 'c1',
        containerName: 'web',
        status: 'queued',
        phase: 'queued',
      });
      const advance = () =>
        listRow({}, { status: 'in-progress', phase: 'pulling', fromVersion: '1.0' });

      store.seedFromContainerList([advance()], 10_000);
      expect(store.byId['op-1'].status).toBe('queued');
      expect(store.byId['op-1'].fromVersion).toBe('1.0');

      store.seedFromContainerList([advance()], 10_001);
      expect(store.byId['op-1'].status).toBe('in-progress');
      expect(store.byId['op-1'].phase).toBe('pulling');
    });

    it('keeps batch fields only when batch id, position and total are all present and consistent', () => {
      const store = useOperationStore();
      const seed = (id: string, extra: Record<string, unknown>) =>
        store.seedFromContainerList(
          [listRow({ id: `row-${id}`, name: id }, { id, ...extra })],
          Date.now(),
        );

      seed('only-batch', { batchId: 'b1' });
      seed('batch-position', { batchId: 'b1', queuePosition: 1 });
      seed('batch-total', { batchId: 'b1', queueTotal: 3 });
      seed('position-total', { queuePosition: 1, queueTotal: 3 });
      seed('last-in-queue', { batchId: 'b1', queuePosition: 3, queueTotal: 3 });

      for (const id of ['only-batch', 'batch-position', 'batch-total', 'position-total']) {
        expect(keysOf(store.byId[id])).not.toContain('batchId');
        expect(keysOf(store.byId[id])).not.toContain('queuePosition');
        expect(keysOf(store.byId[id])).not.toContain('queueTotal');
      }
      expect(store.byId['last-in-queue']).toMatchObject({
        batchId: 'b1',
        queuePosition: 3,
        queueTotal: 3,
      });
    });

    it('leaves out every optional field a bare row does not carry', () => {
      const store = useOperationStore();
      store.seedFromContainerList(
        [{ updateOperation: { id: 'op-bare', status: 'queued', phase: 'queued', updatedAt: 'x' } }],
        Date.now(),
      );

      expect(keysOf(store.byId['op-bare'])).toEqual([
        'lastSeenAt',
        'operationId',
        'phase',
        'status',
        'updatedAt',
      ]);
    });
  });

  describe('batch progress', () => {
    it('counts rolled-back operations as failed and lists only in-progress names as active', () => {
      const store = useOperationStore();
      const change = (
        operationId: string,
        containerName: string,
        status: 'queued' | 'in-progress' | 'rolled-back' | 'succeeded',
      ) =>
        store.applyOperationChanged({
          operationId,
          containerId: `c-${operationId}`,
          containerName,
          batchId: 'batch-1',
          status,
          phase: status === 'queued' ? 'queued' : status === 'in-progress' ? 'pulling' : undefined,
        });
      change('o1', 'alpha', 'in-progress');
      change('o2', 'bravo', 'queued');
      change('o3', 'charlie', 'rolled-back');
      change('o4', 'delta', 'succeeded');

      expect(store.getBatchProgress('batch-1')).toEqual({
        batchId: 'batch-1',
        total: 4,
        succeeded: 1,
        failed: 1,
        active: 2,
        activeContainerNames: ['alpha'],
      });
    });

    it('leaves operations without a container name out of the active names', () => {
      const store = useOperationStore();
      store.applyOperationChanged({
        operationId: 'o1',
        containerId: 'c1',
        containerName: 'alpha',
        batchId: 'batch-1',
        status: 'in-progress',
        phase: 'pulling',
      });
      store.applyOperationChanged({
        operationId: 'o2',
        containerId: 'c2',
        batchId: 'batch-1',
        status: 'in-progress',
        phase: 'pulling',
      });

      expect(store.getBatchProgress('batch-1')?.activeContainerNames).toEqual(['alpha']);
    });

    it('does not group active operations without a batch into a batch', () => {
      const store = useOperationStore();
      store.applyOperationChanged({
        operationId: 'o1',
        containerId: 'c1',
        containerName: 'a',
        status: 'in-progress',
        phase: 'pulling',
      });
      store.applyOperationChanged({
        operationId: 'o2',
        containerId: 'c2',
        containerName: 'b',
        status: 'in-progress',
        phase: 'pulling',
      });
      expect(store.getActiveBatchProgress()).toEqual([]);

      store.applyOperationChanged({
        operationId: 'o3',
        containerId: 'c3',
        containerName: 'c',
        batchId: 'batch-1',
        status: 'in-progress',
        phase: 'pulling',
      });
      store.applyOperationChanged({
        operationId: 'o4',
        containerId: 'c4',
        containerName: 'd',
        batchId: 'batch-1',
        status: 'queued',
        phase: 'queued',
      });

      expect(store.getActiveBatchProgress()).toEqual([
        {
          batchId: 'batch-1',
          total: 2,
          succeeded: 0,
          failed: 0,
          active: 2,
          activeContainerNames: ['c'],
        },
      ]);
    });
  });
});
