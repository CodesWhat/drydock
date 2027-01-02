import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as configuration from '../configuration/index.js';
import { computeDependencyGraph } from '../dependencies/dependency-graph.js';
import * as event from '../event/index.js';
import type { Container } from '../model/container.js';
import type { SucceededContainerUpdateOperationPhase } from '../model/container-update-operation.js';
import * as registry from '../registry/index.js';
import * as containerStore from '../store/container.js';
import type { Database } from '../store/db/driver.js';
import * as updateOperationStore from '../store/update-operation.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import * as dependencyRestart from './dependency-restart.js';
import { awaitOperationTerminal } from './operation-terminal-wait.js';
import { recoverQueuedOperationsOnStartup } from './recovery.js';
import {
  type AcceptedContainerUpdateRequest,
  runAcceptedContainerUpdates,
} from './request-update.js';

/**
 * Spec 7.5 slice 1: the dependency fields have to survive the SQLite store, or
 * every consumer that reads containers back out of it (the dependency graph
 * API, list-view edges, batch update waves) sees no edges at all. This drives
 * the real store and the real wave dispatcher: containers go in through
 * insertContainer, come back out through getContainers, and the batch built
 * from what came back has to update the dependency before its dependent.
 */

function createContainer(id: string, overrides: Partial<Container> = {}): Container {
  return {
    id,
    name: id,
    watcher: 'local',
    image: {
      id: `image-${id}`,
      registry: { name: 'hub', url: 'https://registry-1.docker.io/v2' },
      name: `library/${id}`,
      tag: { value: '1.0.0', semver: true },
      digest: { watch: false },
      architecture: 'amd64',
      os: 'linux',
    },
    result: { tag: '1.0.1' },
    updateAvailable: true,
    ...overrides,
  } as Container;
}

class RecordingAction {
  readonly type = 'docker';
  readonly log: string[] = [];

  constructor(private readonly phase: SucceededContainerUpdateOperationPhase = 'succeeded') {}

  async trigger(container: Container, runtimeContext?: unknown): Promise<void> {
    const operationId = (runtimeContext as { operationId: string }).operationId;
    this.log.push(`start:${container.name}`);
    await Promise.resolve();
    updateOperationStore.markOperationTerminal(operationId, {
      status: 'succeeded',
      phase: this.phase,
    });
    this.log.push(`end:${container.name}`);
  }
}

describe('dependency ordering after a store round trip (spec 7.5 slice 1)', () => {
  let db: Database;

  beforeEach(() => {
    event.clearAllListenersForTests();
    db = createMigratedMemoryDatabase();
    containerStore.createCollections(db);
    updateOperationStore.createCollections(db);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    event.clearAllListenersForTests();
    db.close();
  });

  test('a batch built from stored containers updates the dependency before its dependent', async () => {
    containerStore.insertContainer(
      createContainer('api', {
        dependsOn: ['db'],
        dependsOnSource: 'label',
        dependsOnAction: 'update',
      }),
    );
    containerStore.insertContainer(createContainer('db'));

    const stored = containerStore.getContainers();
    const byName = new Map(stored.map((container) => [container.name, container]));

    expect(computeDependencyGraph(stored).waves).toEqual([['db'], ['api']]);

    const action = new RecordingAction();
    // Dependent first, so an unordered dispatch would start it first.
    const accepted: AcceptedContainerUpdateRequest[] = ['api', 'db'].map((name) => {
      const container = byName.get(name) as Container;
      const operationId = `op-${name}`;
      updateOperationStore.insertOperation({
        id: operationId,
        containerId: container.id,
        containerName: container.name,
        container,
        triggerName: 'recording.action',
        status: 'queued',
        phase: 'queued',
      });
      return { container, operationId, trigger: action };
    });

    await runAcceptedContainerUpdates(accepted, { concurrency: 2 });

    expect(action.log).toEqual(['start:db', 'end:db', 'start:api', 'end:api']);
  });

  function seedInterruptedBatch(inventory: Container[], action = new RecordingAction()) {
    vi.spyOn(configuration, 'getCrossHostOrderingEnabled').mockReturnValue(false);
    vi.spyOn(registry, 'getState').mockReturnValue({
      ...registry.getState(),
      trigger: { 'docker.local': action as never },
    });
    for (const [index, container] of inventory.entries()) {
      containerStore.insertContainer(container);
      updateOperationStore.insertOperation({
        id: `op-${container.id}`,
        containerId: container.id,
        containerName: container.name,
        container,
        triggerName: 'docker.local',
        batchId: 'batch',
        queuePosition: index + 1,
        queueTotal: inventory.length,
        status: 'queued',
        phase: 'queued',
      });
    }
    return action;
  }

  test('skips a same-host dependent after restart when its upstream pull failed', async () => {
    const action = seedInterruptedBatch([
      createContainer('db'),
      createContainer('cache'),
      createContainer('api', { dependsOn: ['db'] }),
    ]);
    updateOperationStore.updateOperation('op-cache', { status: 'in-progress', phase: 'pulling' });
    updateOperationStore.markOperationTerminal('op-db', { status: 'failed', phase: 'pull-failed' });
    updateOperationStore.createCollections(db);

    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 1, abandoned: 1 });
    expect(updateOperationStore.getOperationById('op-api')).toMatchObject({
      status: 'skipped-dependency',
      skippedDependencyReason: 'upstream-failed',
      blockingContainerId: 'db',
      blockingOperationId: 'op-db',
    });
    await expect(awaitOperationTerminal('op-cache', { timeoutMs: 1000 })).resolves.toMatchObject({
      operation: { status: 'succeeded' },
    });
    expect(action.log).toEqual(['start:cache', 'end:cache']);
  });

  test('resumes a same-host dependent when its queued upstream was cancelled', async () => {
    const action = seedInterruptedBatch([
      createContainer('db'),
      createContainer('api', { dependsOn: ['db'] }),
    ]);
    expect(updateOperationStore.requestOperationCancellation('op-db')).toMatchObject({
      outcome: 'cancelled',
    });
    updateOperationStore.createCollections(db);

    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 1, abandoned: 0 });
    await expect(awaitOperationTerminal('op-api', { timeoutMs: 1000 })).resolves.toMatchObject({
      operation: { status: 'succeeded' },
    });
    expect(action.log).toEqual(['start:api', 'end:api']);
  });

  test.each(['dryrun', 'staged'] as const)(
    'preserves a persisted %s phase for restart-only dependents',
    async (phase) => {
      const restart = vi.spyOn(dependencyRestart, 'restartDependentContainer').mockResolvedValue();
      const action = seedInterruptedBatch([
        createContainer('db'),
        createContainer('api', {
          dependsOn: ['db', 'unrelated'],
          dependsOnAction: 'restart',
          updateAvailable: false,
          result: undefined,
        }),
        createContainer('proxy', {
          dependsOn: ['api'],
          dependsOnAction: 'restart',
          updateAvailable: false,
          result: undefined,
        }),
      ]);
      containerStore.insertContainer(createContainer('unrelated'));
      updateOperationStore.markOperationTerminal('op-db', { status: 'succeeded', phase });
      updateOperationStore.createCollections(db);

      expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 2, abandoned: 0 });
      await expect(awaitOperationTerminal('op-proxy', { timeoutMs: 1000 })).resolves.toMatchObject({
        operation: { status: 'succeeded', phase },
      });
      expect(updateOperationStore.getOperationById('op-api')).toMatchObject({
        status: 'succeeded',
        phase,
      });
      expect(restart).not.toHaveBeenCalled();
      expect(action.log).toEqual([]);
    },
  );

  test.each([
    { cache: 'persisted', resumed: 1 },
    { cache: 'resumed', resumed: 2 },
  ])(
    'restarts for a persisted replacement with a $cache staged upstream',
    async ({ cache, resumed }) => {
      const restart = vi.spyOn(dependencyRestart, 'restartDependentContainer').mockResolvedValue();
      const action = seedInterruptedBatch(
        [
          createContainer('db'),
          createContainer('cache'),
          createContainer('api', {
            dependsOn: ['db', 'cache'],
            dependsOnAction: 'restart',
            updateAvailable: false,
            result: undefined,
          }),
        ],
        new RecordingAction('staged'),
      );
      updateOperationStore.markOperationTerminal('op-db', {
        status: 'succeeded',
        phase: 'succeeded',
      });
      if (cache === 'persisted') {
        updateOperationStore.markOperationTerminal('op-cache', {
          status: 'succeeded',
          phase: 'staged',
        });
      }
      updateOperationStore.createCollections(db);

      expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed, abandoned: 0 });
      await expect(awaitOperationTerminal('op-api', { timeoutMs: 1000 })).resolves.toMatchObject({
        operation: { status: 'succeeded', phase: 'succeeded' },
      });
      expect(restart).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'api' }));
      expect(action.log).toEqual(cache === 'persisted' ? [] : ['start:cache', 'end:cache']);
    },
  );
});
