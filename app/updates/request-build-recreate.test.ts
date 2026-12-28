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
  holdRecreation: vi.fn(),
  releaseRecreation: vi.fn(),
}));

vi.mock('../store/container.js', () => ({ getContainer: mocks.getContainer }));
vi.mock('../registry/index.js', () => ({ getState: mocks.getState }));
vi.mock('../store/update-operation.js', () => ({
  getOperationById: mocks.getOperationById,
  getActiveOperationByContainerId: mocks.getActiveOperationByContainerId,
  getActiveOperationByContainerIdentity: mocks.getActiveOperationByContainerIdentity,
  insertOperation: mocks.insertOperation,
  markOperationTerminal: mocks.markOperationTerminal,
  holdRecreation: mocks.holdRecreation,
  releaseRecreation: mocks.releaseRecreation,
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

import { requestBuildRecreate } from './request-build-recreate.js';

const IMAGE = `sha256:${'a'.repeat(64)}`;
const PREVIOUS = `sha256:${'b'.repeat(64)}`;

function createTrigger(overrides: Record<string, unknown> = {}) {
  return {
    type: 'docker',
    configuration: {},
    getId: () => 'docker.update',
    trigger: vi.fn(),
    recreateFromBuild: vi.fn().mockResolvedValue(undefined),
    getRollbackConfig: vi.fn().mockReturnValue({ autoRollback: false }),
    isScanGateActive: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
}

function createContainer(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: `web-${id}`,
    watcher: 'local',
    image: {
      id: PREVIOUS,
      name: 'me/web',
      tag: { value: 'stable' },
      digest: { repo: 'sha256:previous' },
    },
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

    const [outcome] = await request(['c1']);
    await settle();

    expect(outcome).toStrictEqual({
      containerId: 'c1',
      name: 'web-c1',
      operationId: expect.any(String),
    });
    const { operationId } = outcome as { operationId: string };
    const marker = { buildId: 'build-1', imageId: IMAGE, tag: 'me/web:stable', actor: 'admin' };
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
      expect.objectContaining({ id: 'c1' }),
      { plan: createPlan(['c1']), validate, recheck: expect.any(Function) },
      { operationId },
    );
    // Hooks, alerts and notifications get this copy, so it does not name the admin.
    expect(trigger.recreateFromBuild.mock.calls[0][0]).not.toHaveProperty('buildRecreate');
    expect(trigger.trigger).not.toHaveBeenCalled();
    // The final result is recorded by the store, when the operation ends.
    expect(audits()).toStrictEqual([
      {
        action: 'container-update',
        status: 'info',
        container: expect.objectContaining({ id: 'c1' }),
        containerImage: 'me/web:stable',
        fromVersion: `sha256:${'b'.repeat(12)}`,
        toVersion: `sha256:${'a'.repeat(12)}`,
        details: `build=build-1 operation=${operationId} result=accepted`,
        actor: 'admin',
      },
    ]);
  });

  test('closes the operation of a failure the action did not record', async () => {
    setup([createContainer('c1')]);
    trigger.recreateFromBuild.mockRejectedValue(new Error('engine unreachable'));

    await request(['c1']);
    await settle();

    expect(mocks.markOperationTerminal).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ status: 'failed', lastError: 'engine unreachable' }),
    );
    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining('engine unreachable'));
  });

  test('recreates a restart-only dependent instead of restarting it on the old image', async () => {
    setup([
      createContainer('c1'),
      createContainer('c2', { dependsOn: ['web-c1'], dependsOnAction: 'restart' }),
    ]);
    finishWith({ status: 'succeeded', phase: 'succeeded' });

    await request(['c2', 'c1']);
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

    const [outcome] = await request(['c1']);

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

    const [outcome] = await request(['c1']);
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

    await expect(request(['c1'])).resolves.toStrictEqual([
      { containerId: 'c1', name: 'web-c1', error: message },
    ]);
  });

  test('rejects only the containers that fail and still runs the rest', async () => {
    setup([createContainer('c1'), createContainer('c2', { actionTriggerExclude: 'update' })]);

    const outcomes = await request(['c2', 'c1']);
    await settle();

    expect(outcomes).toStrictEqual([
      { containerId: 'c2', name: 'web-c2', error: expect.stringMatching(/excluded/) },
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

    await expect(request(['c1'])).resolves.toStrictEqual([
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

    const [outcome] = await request(['c1']);

    expect(outcome).toHaveProperty('error', expect.any(String));
  });

  test('does not turn an unexpected failure into a per-container rejection', async () => {
    setup([createContainer('c1')]);
    mocks.getActiveOperationByContainerId.mockImplementation(() => {
      throw new Error('store closed');
    });

    await expect(request(['c1'])).rejects.toThrow('store closed');
  });
});

const SCAN_BLOCKED = { updateScan: { status: 'blocked' }, scan: { status: 'blocked' } };

describe('the security blocker', () => {
  test('holds when the built image will not be scanned', async () => {
    trigger = createTrigger({ isScanGateActive: vi.fn().mockResolvedValue(false) });
    setup([createContainer('c1', { security: SCAN_BLOCKED })]);

    await expect(request(['c1'])).resolves.toStrictEqual([
      { containerId: 'c1', name: 'web-c1', error: expect.stringMatching(/Security scan/) },
    ]);
    expect(mocks.insertOperation).not.toHaveBeenCalled();
  });

  test('is left to the gate when the built image will be scanned', async () => {
    setup([createContainer('c1', { security: SCAN_BLOCKED })]);

    const [outcome] = await request(['c1']);

    expect(outcome).toHaveProperty('operationId');
    expect(trigger.isScanGateActive).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1' }));
  });

  test('asks nothing about a container with no scan results', async () => {
    setup([createContainer('c1')]);

    await request(['c1']);
    await settle();

    expect(trigger.isScanGateActive).not.toHaveBeenCalled();
  });

  test('leaves a container with no usable action to the admission refusal', async () => {
    setup([createContainer('c1', { security: SCAN_BLOCKED })], {});

    const [outcome] = await request(['c1']);

    expect(outcome).toHaveProperty('error', expect.stringMatching(/Security scan/));
  });

  test('passes on an unexpected failure while asking', async () => {
    trigger = createTrigger({
      isScanGateActive: vi.fn().mockRejectedValue(new Error('inspect refused')),
    });
    setup([createContainer('c1', { security: SCAN_BLOCKED })]);

    await expect(request(['c1'])).rejects.toThrow('inspect refused');
    expect(mocks.insertOperation).not.toHaveBeenCalled();
  });
});

describe('a previous image with no registry copy', () => {
  const localImage = {
    image: { id: PREVIOUS, name: 'me/web', tag: { value: 'stable' }, isLocalImage: true },
  };

  test.each([
    [{ autoRollback: true }, 'dd.rollback.auto', 'dd.rollback.auto=false'],
    [
      { autoRollback: false, livenessWindow: 1000 },
      'dd.rollback.liveness',
      'dd.rollback.liveness=0',
    ],
    [
      { autoRollback: true, livenessWindow: 1000 },
      'dd.rollback.auto and dd.rollback.liveness',
      'dd.rollback.auto=false and dd.rollback.liveness=0',
    ],
  ])('is refused while a rollback watch is configured (%j)', async (config, labels, remedy) => {
    trigger = createTrigger({ getRollbackConfig: vi.fn().mockReturnValue(config) });
    setup([createContainer('c1', localImage)]);

    await expect(request(['c1'])).resolves.toStrictEqual([
      {
        containerId: 'c1',
        name: 'web-c1',
        error: `Can't honour ${labels}: the image this container runs has no registry copy, so there is nothing to roll back to. Set ${remedy} on the container to recreate it without that watch`,
      },
    ]);
    expect(mocks.insertOperation).not.toHaveBeenCalled();
    expect(audits()).toStrictEqual([]);
  });

  test.each([{ autoRollback: false }, { autoRollback: false, livenessWindow: 0 }])(
    'is accepted when no watch is configured (%j)',
    async (config) => {
      trigger = createTrigger({ getRollbackConfig: vi.fn().mockReturnValue(config) });
      setup([createContainer('c1', localImage)]);

      const [outcome] = await request(['c1']);

      expect(outcome).toHaveProperty('operationId');
    },
  );

  test('does not matter to a container that can be rolled back from a registry', async () => {
    trigger = createTrigger({
      getRollbackConfig: vi.fn().mockReturnValue({ autoRollback: true }),
    });
    setup([createContainer('c1')]);

    const [outcome] = await request(['c1']);

    expect(outcome).toHaveProperty('operationId');
  });
});

describe('selected dependents of a rejected container', () => {
  test('are rejected too, by name, before any operation is created', async () => {
    setup([
      createContainer('c1', { actionTriggerExclude: 'update' }),
      createContainer('c2', { dependsOn: ['web-c1'] }),
      createContainer('c3', { dependsOn: ['web-c2'] }),
      createContainer('c4'),
    ]);

    const outcomes = await request(['c3', 'c2', 'c1', 'c4']);
    await settle();

    const blocked = 'Required upstream dependency web-c1 was not admitted';
    expect(outcomes).toStrictEqual([
      { containerId: 'c3', name: 'web-c3', error: blocked },
      { containerId: 'c2', name: 'web-c2', error: blocked },
      { containerId: 'c1', name: 'web-c1', error: expect.stringMatching(/excluded/) },
      { containerId: 'c4', name: 'web-c4', operationId: expect.any(String) },
    ]);
    expect(mocks.insertOperation).toHaveBeenCalledOnce();
    expect(mocks.insertOperation.mock.calls[0][0]).not.toHaveProperty('batchId');
  });
});

describe('recording the accepted selection', () => {
  function expectFailed(count: number, reason: string) {
    const ids = mocks.insertOperation.mock.calls.slice(0, count).map(([operation]) => operation.id);
    expect(mocks.markOperationTerminal.mock.calls).toStrictEqual(
      ids.map((id) => [id, { status: 'failed', phase: 'failed', lastError: reason }]),
    );
    expect(trigger.recreateFromBuild).not.toHaveBeenCalled();
  }

  test('closes a row that was saved before the insert failed', async () => {
    setup([createContainer('c1')]);
    mocks.insertOperation.mockImplementation((operation) => {
      operations.set(operation.id, { ...operation });
      throw new Error('retention pruning failed');
    });

    await expect(request(['c1'])).rejects.toThrow('retention pruning failed');

    expect([...operations.values()]).toEqual([
      expect.objectContaining({
        status: 'failed',
        lastError: 'The recreation could not be recorded: retention pruning failed',
      }),
    ]);
    expect(trigger.recreateFromBuild).not.toHaveBeenCalled();
  });

  test('fails the rows already inserted when a later insert throws', async () => {
    setup([createContainer('c1'), createContainer('c2')]);
    mocks.insertOperation
      .mockImplementationOnce((operation) => operations.set(operation.id, { ...operation }))
      .mockImplementationOnce(() => {
        throw new Error('disk full');
      });

    await expect(request(['c1', 'c2'])).rejects.toThrow('disk full');
    await settle();

    expectFailed(1, 'The recreation could not be recorded: disk full');
  });

  test('fails every inserted row when an accepted audit write throws', async () => {
    setup([createContainer('c1'), createContainer('c2')]);
    mocks.recordAuditEvent
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new Error('audit closed');
      });

    await expect(request(['c1', 'c2'])).rejects.toThrow('audit closed');
    await settle();

    expectFailed(2, 'The recreation could not be recorded: audit closed');
  });

  test('closes the other rows and keeps the first error when closing one fails', async () => {
    setup([createContainer('c1'), createContainer('c2')]);
    mocks.recordAuditEvent
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new Error('audit closed');
      });
    mocks.markOperationTerminal.mockImplementationOnce(() => {
      throw new Error('store closed');
    });

    await expect(request(['c1', 'c2'])).rejects.toThrow('audit closed');

    expect(mocks.markOperationTerminal).toHaveBeenCalledTimes(2);
    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining('store closed'));
  });
});

describe('the recheck under the update lock', () => {
  async function accept(overrides: Record<string, unknown> = {}) {
    const containers = [createContainer('c1', overrides)];
    setup(containers);
    finishWith({ status: 'succeeded', phase: 'succeeded' });
    const [outcome] = await request(['c1']);
    await settle();
    const { operationId } = outcome as { operationId: string };
    const { recheck } = trigger.recreateFromBuild.mock.calls[0][1];
    // The recheck runs while the operation is still open.
    operations.set(operationId, { ...operations.get(operationId), status: 'queued' });
    mocks.getActiveOperationByContainerId.mockReturnValue({ id: operationId, status: 'queued' });
    return { containers, operationId, recheck: recheck as () => Promise<boolean> };
  }

  test('passes while nothing changed, its own active row aside', async () => {
    const { recheck } = await accept();

    await expect(recheck()).resolves.toBe(false);
  });

  test.each([
    ['updates were set to notify', () => mocks.getUpdateMode.mockReturnValue('notify'), /notify/],
    [
      'another operation is active',
      () => mocks.getActiveOperationByContainerId.mockReturnValue({ id: 'x', status: 'queued' }),
      /already queued/,
    ],
    ['the container is gone', () => setup([]), /no longer exists/],
    [
      'the action policy now excludes it',
      (containers) => Object.assign(containers[0], { actionTriggerExclude: 'update' }),
      /excluded/,
    ],
    [
      'a hard blocker appeared',
      (containers) => Object.assign(containers[0], { name: 'web-old-1700000000000' }),
      /rollback container/,
    ],
    [
      'the action was reloaded under the same ID',
      (containers) => setup(containers, { 'docker.update': createTrigger() }),
      /action for this container changed/,
    ],
    [
      'it was set to mature updates only',
      (containers) => Object.assign(containers[0], { updatePolicy: { maturityMode: 'mature' } }),
      /registry digest policy/,
    ],
    [
      'another action now updates it',
      (containers) =>
        setup(containers, { 'docker.other': createTrigger({ getId: () => 'docker.other' }) }),
      /action for this container changed/,
    ],
  ])('refuses when %s', async (_name, change, message) => {
    const { containers, recheck } = await accept();
    change(containers);

    await expect(recheck()).rejects.toThrow(message);
  });

  test.each([
    ['a blocker it set aside', SCAN_BLOCKED, true],
    ['scan results that block nothing', { scan: { status: 'passed' } }, false],
  ])(
    'says whether the built image has to be scanned, with %s',
    async (_name, security, required) => {
      const { containers, recheck } = await accept();
      Object.assign(containers[0], { security });

      await expect(recheck()).resolves.toBe(required);
    },
  );

  test('still requires the scan admission asked for once the scan result is gone', async () => {
    const { containers, recheck } = await accept({ security: SCAN_BLOCKED });
    Object.assign(containers[0], {
      security: { updateScan: { status: 'error' }, scan: { status: 'error' } },
    });

    await expect(recheck()).resolves.toBe(true);
  });

  test('still refuses what is now held, whatever admission asked for', async () => {
    const { recheck } = await accept({ security: SCAN_BLOCKED });
    mocks.getUpdateMode.mockReturnValue('notify');

    await expect(recheck()).rejects.toThrow('notify');
  });

  test.each(['failed', 'expired', 'succeeded'])(
    'refuses once its own operation is %s',
    async (status) => {
      const { operationId, recheck } = await accept();
      operations.set(operationId, { ...operations.get(operationId), status });

      await expect(recheck()).rejects.toThrow('This recreation was already closed');
    },
  );

  test('passes once the operation is in progress', async () => {
    const { operationId, recheck } = await accept();
    operations.set(operationId, { ...operations.get(operationId), status: 'in-progress' });

    await expect(recheck()).resolves.toBe(false);
  });

  test('reads the scan setting again', async () => {
    const { containers, recheck } = await accept();
    Object.assign(containers[0], { security: SCAN_BLOCKED });
    trigger.isScanGateActive.mockResolvedValue(false);

    await expect(recheck()).rejects.toThrow('Security scan');
  });
});

test('is refused at admission when only a registry digest would satisfy the policy', async () => {
  setup([createContainer('c1', { updatePolicy: { maturityMode: 'mature' } })]);

  await expect(request(['c1'])).resolves.toStrictEqual([
    {
      containerId: 'c1',
      name: 'web-c1',
      error: 'A local image ID cannot satisfy the required registry digest policy',
    },
  ]);
  expect(mocks.insertOperation).not.toHaveBeenCalled();
});

test('refuses the whole selection when a checked container is gone at admission', async () => {
  setup([createContainer('c2', { dependsOn: ['web-c1'] })]);

  await expect(request(['c1', 'c2'])).rejects.toMatchObject({
    status: 409,
    message: 'Selected container web-c1 no longer exists, so nothing was recreated',
  });
  expect(mocks.insertOperation).not.toHaveBeenCalled();
});

describe('the operations a dispatcher holds', () => {
  const ids = () => mocks.insertOperation.mock.calls.map(([operation]) => operation.id);

  test('are held from their insert until the dispatch ends', async () => {
    setup([createContainer('c1')]);
    let finish: () => void = () => {};
    trigger.recreateFromBuild.mockImplementation(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );

    await request(['c1']);
    await settle();

    expect(mocks.holdRecreation.mock.calls).toStrictEqual([[ids()[0]]]);
    expect(mocks.releaseRecreation).not.toHaveBeenCalled();

    finish();
    await settle();

    expect(mocks.releaseRecreation.mock.calls).toStrictEqual([[ids()[0]]]);
  });

  test('are released when the dispatch fails', async () => {
    setup([createContainer('c1')]);
    trigger.recreateFromBuild.mockRejectedValue(new Error('engine unreachable'));

    await request(['c1']);
    await settle();

    expect(mocks.releaseRecreation.mock.calls).toStrictEqual([[ids()[0]]]);
  });

  /** The first recreation fails and cannot be recorded, which rejects the dispatch early. */
  function failWithoutRecord(rest: () => Promise<void>) {
    trigger.recreateFromBuild.mockImplementation((container) =>
      container.id === 'c1' ? Promise.reject(new Error('engine unreachable')) : rest(),
    );
    mocks.markOperationTerminal.mockImplementation(() => {
      throw new Error('store closed');
    });
  }

  test('keep a recreation that is still running when the dispatch rejects', async () => {
    setup([createContainer('c1'), createContainer('c2')]);
    let finish: () => void = () => {};
    failWithoutRecord(() => new Promise<void>((resolve) => (finish = resolve)));

    await request(['c1', 'c2']);
    await settle();

    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining('store closed'));
    expect(mocks.releaseRecreation.mock.calls).toStrictEqual([[ids()[0]]]);

    finish();
    await settle();

    expect(mocks.releaseRecreation.mock.calls).toStrictEqual([[ids()[0]], [ids()[1]]]);
  });

  test('are released for a recreation that will never be dispatched', async () => {
    setup([createContainer('c1'), createContainer('c2', { dependsOn: ['web-c1'] })]);
    failWithoutRecord(() => Promise.resolve());

    await request(['c1', 'c2']);
    await settle();

    expect(trigger.recreateFromBuild).toHaveBeenCalledOnce();
    expect(mocks.releaseRecreation.mock.calls).toStrictEqual([[ids()[0]], [ids()[1]]]);
  });

  test('are released when abandoned, even if they cannot be closed', async () => {
    setup([createContainer('c1')]);
    mocks.recordAuditEvent.mockImplementationOnce(() => {
      throw new Error('audit closed');
    });
    mocks.markOperationTerminal.mockImplementationOnce(() => {
      throw new Error('store closed');
    });

    await expect(request(['c1'])).rejects.toThrow('audit closed');

    expect(mocks.releaseRecreation.mock.calls).toStrictEqual([[ids()[0]]]);
  });
});
