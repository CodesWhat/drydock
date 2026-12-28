import { afterEach, describe, expect, test, vi } from 'vitest';
import { ddEnvVars } from '../../../configuration/index.js';
import type { Container } from '../../../model/container.js';
import type { CrudHandlerContext } from '../crud-context.js';
import {
  attachInProgressUpdateOperation,
  attachUpdateEligibility,
  buildContainerListResponse,
} from './list.js';

vi.mock('../../../store/settings.js', () => ({ getUpdateMode: vi.fn(() => 'auto') }));

const UPDATED_AT = '2026-04-01T12:00:00.000Z';

function createContainer(overrides: Record<string, unknown> = {}): Container {
  return {
    id: 'c1',
    name: 'web',
    displayName: 'web',
    status: 'running',
    watcher: 'local',
    image: {
      id: 'image-1',
      registry: { name: 'dockerhub', url: 'https://registry-1.docker.io' },
      name: 'nginx',
      tag: { value: '1.0.0', semver: true },
      digest: { watch: false },
      architecture: 'amd64',
      os: 'linux',
    },
    updateAvailable: false,
    updateKind: { kind: 'unknown' },
    ...overrides,
  } as Container;
}

function createOperation(overrides: Record<string, unknown> = {}) {
  return {
    id: 'op-1',
    status: 'in-progress',
    phase: 'pulling',
    updatedAt: UPDATED_AT,
    ...overrides,
  };
}

function createContext({
  containers = [createContainer()],
  operations,
  operationById,
  operationByIdentity,
}: {
  containers?: Container[];
  operations?: unknown[];
  operationById?: unknown;
  operationByIdentity?: unknown;
} = {}): CrudHandlerContext {
  return {
    getContainersFromStore: vi.fn(() => containers),
    getContainersRawFromStore: vi.fn(() => containers),
    getContainerCountFromStore: vi.fn(() => containers.length),
    updateOperationStore: {
      getActiveOperationByContainerId: vi.fn(() => operationById),
      getActiveOperationByContainerIdentity: vi.fn(() => operationByIdentity),
      ...(operations ? { listActiveOperations: vi.fn(() => operations) } : {}),
    },
    getAgent: vi.fn(),
    getWatchers: vi.fn(() => ({})),
    redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
  } as unknown as CrudHandlerContext;
}

function listContainers(context: CrudHandlerContext, query: Record<string, string> = {}) {
  return buildContainerListResponse(context, query as never, '/api/v1/containers');
}

/** The id of the operation shown on each row, in the order the rows were given. */
function shownOperationIds(operations: unknown[], containers: Container[]) {
  const context = createContext({ containers, operations });
  return listContainers(context).data.map((container) => container.updateOperation?.id);
}

describe('dependency badge counts', () => {
  afterEach(() => {
    delete ddEnvVars.DD_UPDATE_CROSS_HOST_ORDERING;
  });

  const countsById = (containers: Container[]) =>
    Object.fromEntries(
      containers.map((container) => {
        const row = container as Container & { dependencyCount: number; dependentCount: number };
        return [row.id, [row.dependencyCount, row.dependentCount]];
      }),
    );

  test('a restricted key never counts containers outside its scope', () => {
    const fleet = [
      createContainer({ id: 'db', name: 'db' }),
      createContainer({ id: 'api', name: 'api', dependsOn: ['db', 'hidden-cache'] }),
      createContainer({ id: 'hidden-cache', name: 'hidden-cache' }),
      createContainer({ id: 'hidden-job', name: 'hidden-job', dependsOn: ['db'] }),
    ];

    const response = buildContainerListResponse(
      createContext({ containers: fleet }),
      {} as never,
      '/api/v1/containers',
      (container) => !container.name.startsWith('hidden-'),
    );

    expect(countsById(response.data)).toEqual({ db: [0, 1], api: [1, 0] });
  });

  test('adds up every dependency and every dependent of a container', () => {
    const fleet = [
      createContainer({ id: 'db', name: 'db' }),
      createContainer({ id: 'cache', name: 'cache' }),
      createContainer({ id: 'api', name: 'api', dependsOn: ['db', 'cache'] }),
      createContainer({ id: 'worker', name: 'worker', dependsOn: ['db'] }),
    ];

    const response = listContainers(createContext({ containers: fleet }));

    expect(countsById(response.data)).toEqual({
      db: [0, 2],
      cache: [0, 1],
      api: [2, 0],
      worker: [1, 0],
    });
  });

  test('counts a dependency on another host when cross-host ordering is enabled', () => {
    ddEnvVars.DD_UPDATE_CROSS_HOST_ORDERING = 'true';
    const fleet = [
      createContainer({ id: 'app', name: 'app', agent: 'edge-a', dependsOn: ['edge-b:db'] }),
      createContainer({ id: 'db', name: 'db', agent: 'edge-b' }),
    ];

    const response = listContainers(createContext({ containers: fleet }));

    expect(countsById(response.data)).toEqual({ app: [1, 0], db: [0, 1] });
  });
});

describe('batch queue details on an active update', () => {
  const queueDetails = (queue: Record<string, unknown>) =>
    attachInProgressUpdateOperation(
      createContext({ operationById: createOperation(queue) }),
      createContainer(),
    ).updateOperation;

  test.each([
    ['no batch id', { queuePosition: 1, queueTotal: 4 }],
    ['no position', { batchId: 'b', queueTotal: 4 }],
    ['no total', { batchId: 'b', queuePosition: 1 }],
    ['a negative position', { batchId: 'b', queuePosition: -1, queueTotal: 4 }],
    ['a fractional position', { batchId: 'b', queuePosition: 1.5, queueTotal: 4 }],
    ['a decimal string position', { batchId: 'b', queuePosition: '1.5', queueTotal: 4 }],
    ['digits followed by text', { batchId: 'b', queuePosition: '12a', queueTotal: 40 }],
    ['text followed by digits', { batchId: 'b', queuePosition: 'a12', queueTotal: 40 }],
    ['an unsafe integer total', { batchId: 'b', queuePosition: 1, queueTotal: 2 ** 53 }],
    ['an unsafe digit string', { batchId: 'b', queuePosition: 1, queueTotal: '9007199254740993' }],
  ])('leaves them all out with %s', (_case, queue) => {
    expect(queueDetails(queue)).toEqual({
      id: 'op-1',
      status: 'in-progress',
      phase: 'pulling',
      updatedAt: UPDATED_AT,
    });
  });

  test.each([
    ['the last place in the queue', 3, 3, 3, 3],
    ['multi-digit strings', '12', '40', 12, 40],
  ])('keeps them for %s', (_case, queuePosition, queueTotal, position, total) => {
    expect(queueDetails({ batchId: 'b', queuePosition, queueTotal })).toEqual(
      expect.objectContaining({ batchId: 'b', queuePosition: position, queueTotal: total }),
    );
  });
});

describe('update eligibility while an operation is active', () => {
  const updatable = () =>
    createContainer({
      result: { tag: '1.1.0' },
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '1.1.0', semverDiff: 'minor' },
    });
  const activeBlocker = (context: CrudHandlerContext) =>
    attachUpdateEligibility(context, updatable()).updateEligibility?.blockers.find(
      (blocker) => blocker.reason === 'active-operation',
    );

  test('blocks a container whose update is already queued', () => {
    const context = createContext({ operationById: { id: 'op-1', status: 'queued' } });

    expect(activeBlocker(context)?.details).toEqual({ operationId: 'op-1', status: 'queued' });
  });

  test('treats a null answer from the store as no active operation', () => {
    const context = createContext({ operationByIdentity: null });

    expect(activeBlocker(context)).toBeUndefined();
  });

  test('blocks a listed row when the list has active operations', () => {
    const operation = createOperation({ containerId: 'c1' });
    const context = createContext({
      containers: [updatable()],
      operations: [operation],
      operationById: operation,
    });

    const [row] = listContainers(context).data;

    expect(row.updateEligibility?.blockers).toContainEqual(
      expect.objectContaining({ reason: 'active-operation' }),
    );
  });
});

describe('matching active operations to listed rows', () => {
  test.each([
    ['container id', { containerId: ' c1 ' }],
    ['replacement container id', { newContainerId: ' c1 ' }],
    ['plain name of an operation with no other identity', { containerName: ' web ' }],
  ])('ignores padding around the %s', (_case, identity) => {
    expect(shownOperationIds([createOperation(identity)], [createContainer()])).toEqual(['op-1']);
  });

  test('ignores padding around the identity in the container snapshot', () => {
    const operation = createOperation({
      container: { name: ' web ', agent: ' edge ', watcher: ' local ' },
    });

    expect(shownOperationIds([operation], [createContainer({ agent: 'edge' })])).toEqual(['op-1']);
  });

  test('keeps same-named containers on different agents and watchers apart', () => {
    const operation = createOperation({ containerName: 'web', agent: 'ab', watcher: 'c' });
    const rows = [
      createContainer({ id: 'c1', agent: 'a', watcher: 'bc' }),
      createContainer({ id: 'c2', agent: 'ab', watcher: 'c' }),
    ];

    expect(shownOperationIds([operation], rows)).toEqual([undefined, 'op-1']);
  });

  test('takes the name from the container snapshot over the recorded name', () => {
    const operation = createOperation({
      containerName: 'web-old',
      container: { name: 'web', watcher: 'local' },
    });
    const rows = [createContainer({ id: 'c1' }), createContainer({ id: 'c2', name: 'web-old' })];

    expect(shownOperationIds([operation], rows)).toEqual(['op-1', undefined]);
  });

  test('uses the recorded name when the container snapshot has none', () => {
    const operation = createOperation({ containerName: 'web', container: { watcher: 'local' } });

    expect(shownOperationIds([operation], [createContainer()])).toEqual(['op-1']);
  });

  test.each([null, 'web-snapshot'])(
    'reads agent and watcher from the operation when its container field is %j',
    (container) => {
      const operation = createOperation({ containerName: 'web', watcher: 'local', container });

      expect(shownOperationIds([operation], [createContainer()])).toEqual(['op-1']);
    },
  );

  test.each([null, 'web-snapshot'])(
    'matches by plain name when the only identity is a container field of %j',
    (container) => {
      const operation = createOperation({ containerName: 'web', container });

      expect(shownOperationIds([operation], [createContainer()])).toEqual(['op-1']);
    },
  );

  test.each([
    ['only an agent', { agent: 'edge' }],
    ['a blank watcher', { watcher: ' ' }],
    ['a container snapshot without a watcher', { container: { agent: 'edge' } }],
  ])('never falls back to the plain name for an operation with %s', (_case, identity) => {
    const operation = createOperation({ containerName: 'web', ...identity });

    expect(shownOperationIds([operation], [createContainer()])).toEqual([undefined]);
  });

  test.each([
    ['container id', { containerId: 'gone' }],
    ['replacement container id', { newContainerId: 'gone' }],
  ])('does not move an operation with a %s to a same-named row', (_case, identity) => {
    const operation = createOperation({ containerName: 'web', ...identity });

    expect(shownOperationIds([operation], [createContainer()])).toEqual([undefined]);
  });

  test('shows the later listed of two operations with the same timestamp', () => {
    const operations = [
      createOperation({ id: 'op-1', containerId: 'c1' }),
      createOperation({ id: 'op-2', containerId: 'c1' }),
    ];

    expect(shownOperationIds(operations, [createContainer()])).toEqual(['op-2']);
  });

  test('skips a finished operation listed for the same container as an active one', () => {
    const operations = [
      createOperation({ id: 'op-live', containerId: 'c1' }),
      createOperation({ id: 'op-done', containerId: 'c1', status: 'succeeded' }),
    ];

    expect(shownOperationIds(operations, [createContainer()])).toEqual(['op-live']);
  });

  test.each([
    ['no identity at all', {}],
    ['a watcher but no name or id', { watcher: 'local' }],
  ])('asks the store per row when the listed operation has %s', (_case, identity) => {
    const context = createContext({
      operations: [createOperation(identity)],
      operationById: createOperation({ id: 'op-from-store' }),
    });

    expect(listContainers(context).data[0].updateOperation?.id).toBe('op-from-store');
  });

  test('gives a row without an active operation no updateOperation field', () => {
    const context = createContext({ operations: [createOperation({ containerId: 'other' })] });

    expect(listContainers(context).data[0]).not.toHaveProperty('updateOperation');
  });
});

describe('filtering and paging the list', () => {
  test('returns and counts only explicitly watched containers for kind=watched', () => {
    const containers = [
      createContainer({ id: 'c1', name: 'alpha', labels: { 'dd.watch': 'true' } }),
      createContainer({ id: 'c2', name: 'bravo' }),
    ];

    const response = listContainers(createContext({ containers }), { kind: 'watched' });

    expect(response.data.map((container) => container.id)).toEqual(['c1']);
    expect(response.total).toBe(1);
  });

  test('never reports a next page when there is no page limit', () => {
    const context = createContext();
    vi.mocked(context.getContainerCountFromStore).mockReturnValue(5);

    const response = listContainers(context, { offset: '1' });

    expect(response).toEqual(expect.objectContaining({ limit: 0, total: 5, hasMore: false }));
  });
});
