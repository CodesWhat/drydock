const mocks = vi.hoisted(() => ({
  getContainer: vi.fn(),
  getState: vi.fn(),
  getOperationById: vi.fn(),
  getActiveOperationByContainerId: vi.fn(),
  getActiveOperationByContainerIdentity: vi.fn(),
  insertOperation: vi.fn(),
  markOperationTerminal: vi.fn(),
  getUpdateMode: vi.fn(),
  recordAuditEvent: vi.fn(),
  restartDependentContainer: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../store/container.js', () => ({ getContainer: mocks.getContainer }));
vi.mock('../registry/index.js', () => ({ getState: mocks.getState }));
vi.mock('../store/update-operation.js', () => ({
  getOperationById: mocks.getOperationById,
  getActiveOperationByContainerId: mocks.getActiveOperationByContainerId,
  getActiveOperationByContainerIdentity: mocks.getActiveOperationByContainerIdentity,
  insertOperation: mocks.insertOperation,
  markOperationTerminal: mocks.markOperationTerminal,
  getRecentTerminalSucceededOperationByContainerIdentity: vi.fn(),
  hasOtherActiveOperationByContainerIdentity: vi.fn(() => false),
  getUpdateOperationActiveTtlMs: () => 1_800_000,
}));
vi.mock('../store/settings.js', () => ({ getUpdateMode: mocks.getUpdateMode }));
vi.mock('../store/group-policy.js', () => ({
  withCurrentGroupPolicy: (container) => container,
}));
vi.mock('../api/audit-events.js', () => ({ recordAuditEvent: mocks.recordAuditEvent }));
vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: mocks.warn, debug: vi.fn() }) },
}));
vi.mock('./dependency-restart.js', () => ({
  restartDependentContainer: mocks.restartDependentContainer,
}));

import { auditBuildRecreate, requestBuildRecreate } from './request-build-recreate.js';

const IMAGE = `sha256:${'a'.repeat(64)}`;
const PREVIOUS = `sha256:${'b'.repeat(64)}`;

function createTrigger(overrides: Record<string, unknown> = {}) {
  return {
    type: 'docker',
    configuration: {},
    getId: () => 'docker.update',
    trigger: vi.fn(),
    recreateFromBuild: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function createContainer(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: `web-${id}`,
    watcher: 'local',
    image: { id: PREVIOUS, name: 'me/web', tag: { value: 'stable' } },
    updateAvailable: false,
    updateKind: { kind: 'unknown' },
    ...overrides,
  };
}

function createPlan(ids: string[]) {
  return {
    buildId: 'build-1',
    hostId: 'docker.local',
    tag: 'me/web:stable',
    imageId: IMAGE,
    targets: ids.map((id) => ({ id, name: `web-${id}`, previousImageId: PREVIOUS })),
  };
}

const operations = new Map<string, Record<string, unknown>>();
let trigger: ReturnType<typeof createTrigger>;
const validate = vi.fn();

function setup(containers: ReturnType<typeof createContainer>[], triggers?: object) {
  mocks.getContainer.mockImplementation((id) => containers.find((entry) => entry.id === id));
  mocks.getState.mockReturnValue({
    trigger: triggers ?? { 'docker.update': trigger },
    watcher: {},
  });
}

function request(ids: string[]) {
  return requestBuildRecreate({ plan: createPlan(ids), validate, actor: 'admin' });
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}

function audits() {
  return mocks.recordAuditEvent.mock.calls.map(([entry]) => entry);
}

beforeEach(() => {
  vi.resetAllMocks();
  operations.clear();
  trigger = createTrigger();
  mocks.getUpdateMode.mockReturnValue('auto');
  mocks.insertOperation.mockImplementation((operation) => {
    operations.set(operation.id, { ...operation });
  });
  mocks.getOperationById.mockImplementation((id) => operations.get(id));
  mocks.markOperationTerminal.mockImplementation((id, patch) => {
    operations.set(id, { ...operations.get(id), ...patch });
  });
});

function finishWith(patch: Record<string, unknown>) {
  trigger.recreateFromBuild.mockImplementation(async (_container, _recreate, context) => {
    operations.set(context.operationId, { ...operations.get(context.operationId), ...patch });
  });
}

describe('requestBuildRecreate', () => {
  test('queues a marked operation and recreates through the native Docker action', async () => {
    setup([createContainer('c1')]);
    finishWith({ status: 'succeeded', phase: 'succeeded' });

    const [outcome] = request(['c1']);
    await settle();

    expect(outcome).toStrictEqual({
      containerId: 'c1',
      name: 'web-c1',
      operationId: expect.any(String),
    });
    const { operationId } = outcome as { operationId: string };
    const marker = { buildId: 'build-1', imageId: IMAGE, tag: 'me/web:stable' };
    expect(mocks.insertOperation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        id: operationId,
        status: 'queued',
        triggerName: 'docker.update',
        container: expect.objectContaining({ id: 'c1', buildRecreate: marker }),
      }),
      expect.anything(),
    );
    expect(mocks.insertOperation.mock.calls[0][0]).not.toHaveProperty('batchId');
    expect(trigger.recreateFromBuild).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c1', buildRecreate: marker }),
      { plan: createPlan(['c1']), validate },
      { operationId },
    );
    expect(trigger.trigger).not.toHaveBeenCalled();
    const entry = {
      action: 'container-update',
      container: expect.objectContaining({ id: 'c1' }),
      containerImage: 'me/web:stable',
      fromVersion: PREVIOUS,
      toVersion: IMAGE,
    };
    expect(audits()).toStrictEqual([
      {
        ...entry,
        status: 'info',
        details: `build=build-1 operation=${operationId} result=accepted`,
        actor: 'admin',
      },
      {
        ...entry,
        status: 'success',
        details: `build=build-1 operation=${operationId} result=succeeded`,
        actor: 'admin',
      },
    ]);
  });

  test.each([
    [{ status: 'succeeded', phase: 'dryrun' }, 'dryrun', 'info'],
    [{ status: 'in-progress', phase: 'rollback-deferred' }, 'in-progress', 'info'],
    [{ status: 'rolled-back', phase: 'rolled-back' }, 'rolled-back', 'error'],
  ])('audits the outcome %j', async (patch, result, status) => {
    setup([createContainer('c1')]);
    finishWith(patch);

    request(['c1']);
    await settle();

    expect(audits()[1]).toMatchObject({
      status,
      details: expect.stringContaining(`result=${result}`),
    });
  });

  test('audits an outcome whose operation is gone', async () => {
    setup([createContainer('c1')]);
    trigger.recreateFromBuild.mockImplementation(async () => operations.clear());

    request(['c1']);
    await settle();

    expect(audits()[1]).toMatchObject({
      status: 'error',
      details: expect.stringContaining('result=unknown'),
    });
  });

  test('closes the operation and audits a failure the action did not record', async () => {
    setup([createContainer('c1')]);
    trigger.recreateFromBuild.mockRejectedValue(new Error('engine unreachable'));

    request(['c1']);
    await settle();

    expect(mocks.markOperationTerminal).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ status: 'failed', lastError: 'engine unreachable' }),
    );
    expect(audits()[1]).toMatchObject({ status: 'error' });
    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining('engine unreachable'));
  });

  test('recreates a restart-only dependent instead of restarting it on the old image', async () => {
    setup([
      createContainer('c1'),
      createContainer('c2', { dependsOn: ['web-c1'], dependsOnAction: 'restart' }),
    ]);
    finishWith({ status: 'succeeded', phase: 'succeeded' });

    request(['c2', 'c1']);
    await settle();
    await settle();

    expect(trigger.recreateFromBuild.mock.calls.map(([container]) => container.id)).toStrictEqual([
      'c1',
      'c2',
    ]);
    expect(mocks.restartDependentContainer).not.toHaveBeenCalled();
    expect(mocks.insertOperation.mock.calls.map(([operation]) => operation)).toEqual([
      expect.objectContaining({ batchId: expect.any(String), queuePosition: 1, queueTotal: 2 }),
      expect.objectContaining({ queuePosition: 2, queueTotal: 2 }),
    ]);
  });

  test('accepts manual mode, a local image and a registry candidate that is itself blocked', async () => {
    mocks.getUpdateMode.mockReturnValue('manual');
    setup([
      createContainer('c1', {
        image: { id: PREVIOUS, name: 'me/web', tag: { value: 'stable' }, isLocalImage: true },
        result: { tag: 'newer' },
        security: { updateScan: { status: 'blocked' }, scan: { status: 'blocked' } },
        updateRollback: { targetDigest: 'newer' },
      }),
    ]);

    const [outcome] = request(['c1']);

    expect(outcome).toHaveProperty('operationId');
  });

  test.each([
    ['notify mode', {}, /notify/],
    ['a rollback container', { name: 'web-old-1700000000000' }, /rollback container/],
    ['an excluding action policy', { actionTriggerExclude: 'update' }, /Trigger excluded/],
    ['an including policy naming another', { actionTriggerInclude: 'other' }, /action/],
  ])('rejects %s without queueing anything', async (name, overrides, message) => {
    if (name === 'notify mode') {
      mocks.getUpdateMode.mockReturnValue('notify');
    }
    if (name === 'an including policy naming another') {
      trigger = createTrigger({ configuration: { auto: 'oninclude' } });
    }
    setup([createContainer('c1', overrides)]);

    const [outcome] = request(['c1']);
    await settle();

    expect(outcome).toStrictEqual({
      containerId: 'c1',
      name: 'web-c1',
      error: expect.stringMatching(message),
    });
    expect(mocks.insertOperation).not.toHaveBeenCalled();
    expect(audits()).toStrictEqual([]);
  });

  test.each([
    [{ status: 'queued' }, 'Container update already queued'],
    [{ status: 'in-progress' }, 'Container update already in progress'],
  ])('rejects a container with an active operation (%j)', async (active, message) => {
    mocks.getActiveOperationByContainerId.mockReturnValue(active);
    setup([createContainer('c1')]);

    expect(request(['c1'])).toStrictEqual([{ containerId: 'c1', name: 'web-c1', error: message }]);
  });

  test('rejects only the containers that fail and still runs the rest', async () => {
    setup([createContainer('c1')]);

    const outcomes = request(['gone', 'c1']);
    await settle();

    expect(outcomes).toStrictEqual([
      {
        containerId: 'gone',
        name: 'web-gone',
        error: 'The selected container no longer exists',
      },
      { containerId: 'c1', name: 'web-c1', operationId: expect.any(String) },
    ]);
    expect(trigger.recreateFromBuild).toHaveBeenCalledOnce();
  });

  test('rejects a container that another kind of action updates', async () => {
    const labels = { 'com.docker.compose.project': 'p', 'com.docker.compose.service': 's' };
    setup([createContainer('c1', { labels, updateKind: { kind: 'tag' } })], {
      'portainer.update': createTrigger({
        type: 'portainer',
        getId: () => 'portainer.update',
      }),
    });

    expect(request(['c1'])).toStrictEqual([
      {
        containerId: 'c1',
        name: 'web-c1',
        error:
          'Recreating from a build needs a native Docker action, and portainer.update updates this container',
      },
    ]);
  });

  test('rejects a container with no update action', async () => {
    setup([createContainer('c1')], {});

    const [outcome] = request(['c1']);

    expect(outcome).toHaveProperty('error', expect.any(String));
  });

  test('does not turn an unexpected failure into a per-container rejection', () => {
    setup([createContainer('c1')]);
    mocks.getActiveOperationByContainerId.mockImplementation(() => {
      throw new Error('store closed');
    });

    expect(() => request(['c1'])).toThrow('store closed');
  });
});

describe('auditBuildRecreate', () => {
  test('leaves the actor to the request context when none is given', () => {
    const container = createContainer('c1', {
      buildRecreate: { buildId: 'build-1', imageId: IMAGE, tag: 'me/web:stable' },
    });

    auditBuildRecreate(container as never, 'op-1', 'failed');

    expect(audits()[0]).toMatchObject({ status: 'error' });
    expect(audits()[0]).not.toHaveProperty('actor');
  });
});
