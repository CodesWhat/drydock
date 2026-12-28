import { describe, expect, test, vi } from 'vitest';

import SelfUpdateOrchestrator from './SelfUpdateOrchestrator.js';

const FULL_ID = 'a1b2c3d4e5f60123456789abcdef0123456789abcdef0123456789abcdef0123';
const SHORT_ID = FULL_ID.slice(0, 12);

function createLog() {
  return { info: vi.fn(), warn: vi.fn() };
}

function createContainer(overrides: Record<string, unknown> = {}) {
  return {
    id: FULL_ID,
    name: 'drydock',
    image: { name: 'ghcr.io/acme/drydock', tag: { value: '1.0.0' } },
    ...overrides,
  };
}

function createContext() {
  const newContainer = {
    inspect: vi.fn().mockResolvedValue({ Id: 'new-container-id' }),
    remove: vi.fn().mockResolvedValue(undefined),
  };
  const helperContainer = { start: vi.fn().mockResolvedValue(undefined) };
  const dockerApi = { createContainer: vi.fn().mockResolvedValue(helperContainer) };
  return {
    dockerApi,
    auth: { username: 'bot' },
    newImage: 'ghcr.io/acme/drydock:2.0.0',
    currentContainer: { rename: vi.fn().mockResolvedValue(undefined) },
    currentContainerSpec: {
      Name: '/drydock',
      Id: 'old-container-id',
      HostConfig: { Binds: ['/var/run/docker.sock:/var/run/docker.sock'] },
    },
    newContainer,
    helperContainer,
  };
}

function createOrchestrator(overrides: Record<string, unknown> = {}) {
  return new SelfUpdateOrchestrator({
    getConfiguration: () => ({ dryrun: false }),
    runtimeConfigManager: {
      getCloneRuntimeConfigOptions: vi.fn().mockResolvedValue({ runtime: true }),
    },
    pullImage: vi.fn().mockResolvedValue(undefined),
    cloneContainer: vi.fn(() => ({ cloned: true })),
    createContainer: vi.fn(),
    insertContainerImageBackup: vi.fn(),
    emitSelfUpdateStarting: vi.fn().mockResolvedValue(undefined),
    createOperationId: vi.fn(() => 'generated-operation-id'),
    resolveSelfContainerIdentity: vi.fn().mockResolvedValue({ id: FULL_ID, name: 'drydock' }),
    ...overrides,
  } as never);
}

function classify(
  container: Record<string, unknown>,
  identity: { id: string; name: string },
): string {
  return createOrchestrator().classifySelfUpdateFromIdentity(container as never, identity);
}

describe('SelfUpdateOrchestrator defaults', () => {
  test('the default finalize URL is the loopback internal endpoint', () => {
    expect(new SelfUpdateOrchestrator().resolveFinalizeUrl()).toBe(
      'http://127.0.0.1:3000/api/v1/internal/self-update/finalize',
    );
  });
});

describe('SelfUpdateOrchestrator image matching', () => {
  test('a container with no image is a peer, not a crash', async () => {
    const orchestrator = createOrchestrator();
    await expect(
      orchestrator.classifySelfUpdate({ id: FULL_ID, name: 'drydock' } as never, {}),
    ).resolves.toBe('peer');
  });

  test('a container whose image has no name is a peer, not a crash', async () => {
    const orchestrator = createOrchestrator();
    await expect(
      orchestrator.classifySelfUpdate(
        createContainer({ image: { tag: { value: '1' } } }) as never,
        {},
      ),
    ).resolves.toBe('peer');
  });
});

describe('SelfUpdateOrchestrator identity normalisation', () => {
  test('trims whitespace around the candidate id before comparing', () => {
    expect(
      classify(createContainer({ id: `  ${FULL_ID}  `, name: 'web' }), { id: FULL_ID, name: 'x' }),
    ).toBe('current');
  });

  test('trims whitespace around the Docker-resolved id before comparing', () => {
    expect(classify(createContainer({ name: 'web' }), { id: `  ${FULL_ID}  `, name: 'x' })).toBe(
      'current',
    );
  });

  test('trims whitespace around the candidate name before comparing', () => {
    expect(
      classify(createContainer({ id: 'cand', name: '  drydock  ' }), {
        id: 'self',
        name: 'drydock',
      }),
    ).toBe('current');
  });

  test('trims whitespace around the Docker-resolved name before comparing', () => {
    expect(
      classify(createContainer({ id: 'cand', name: 'drydock' }), {
        id: 'self',
        name: '  drydock  ',
      }),
    ).toBe('current');
  });

  test('strips every leading slash from the candidate name', () => {
    expect(
      classify(createContainer({ id: 'cand', name: '//drydock' }), { id: 'self', name: 'drydock' }),
    ).toBe('current');
  });

  test('strips every leading slash from the Docker-resolved name', () => {
    expect(
      classify(createContainer({ id: 'cand', name: 'drydock' }), { id: 'self', name: '//drydock' }),
    ).toBe('current');
  });

  test('keeps a slash inside the candidate name', () => {
    expect(
      classify(createContainer({ id: 'cand', name: 'my/app' }), { id: 'self', name: 'myapp' }),
    ).toBe('peer');
  });

  test('keeps a slash inside the Docker-resolved name', () => {
    expect(
      classify(createContainer({ id: 'cand', name: 'myapp' }), { id: 'self', name: 'my/app' }),
    ).toBe('peer');
  });
});

describe('SelfUpdateOrchestrator short and full id matching', () => {
  test.each([
    ['candidate', `${SHORT_ID}zz${SHORT_ID}`, SHORT_ID],
    ['self', SHORT_ID, `${SHORT_ID}zz${SHORT_ID}`],
    ['longer candidate', `ffffffffffff${SHORT_ID}`, SHORT_ID],
    ['longer self', SHORT_ID, `ffffffffffff${SHORT_ID}`],
  ])('a %s id that only ends like the other id is not a match', (_side, id, selfId) => {
    expect(classify({ id, name: 'other' }, { id: selfId, name: 'drydock' })).toBe('peer');
  });

  test('a full candidate id matches the short id Docker reports', () => {
    expect(
      classify(createContainer({ id: FULL_ID, name: 'web' }), { id: SHORT_ID, name: 'x' }),
    ).toBe('current');
  });

  test('a short candidate id matches the full id Docker reports', () => {
    expect(
      classify(createContainer({ id: SHORT_ID, name: 'web' }), { id: FULL_ID, name: 'x' }),
    ).toBe('current');
  });

  test('unrelated hex ids with different names are peers', () => {
    const other = 'ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100';
    expect(classify(createContainer({ id: other, name: 'web' }), { id: FULL_ID, name: 'x' })).toBe(
      'peer',
    );
  });

  test('a candidate id with a non-hex tail is not a prefix match', () => {
    expect(
      classify(createContainer({ id: `${SHORT_ID}zz`, name: 'web' }), { id: SHORT_ID, name: 'x' }),
    ).toBe('peer');
  });

  test('a Docker id with a non-hex tail is not a prefix match', () => {
    expect(
      classify(createContainer({ id: SHORT_ID, name: 'web' }), { id: `${SHORT_ID}zz`, name: 'x' }),
    ).toBe('peer');
  });
});

describe('SelfUpdateOrchestrator notification', () => {
  test('notifies the UI when the configuration getter returns nothing', async () => {
    const emitSelfUpdateStarting = vi.fn().mockResolvedValue(undefined);
    const orchestrator = createOrchestrator({ emitSelfUpdateStarting });
    const self = createContainer();
    await orchestrator.classifySelfUpdate(self as never, {});
    orchestrator.getConfiguration = (() => undefined) as never;

    await orchestrator.maybeNotify(self as never, createLog(), 'op-1');

    expect(emitSelfUpdateStarting).toHaveBeenCalledWith(expect.objectContaining({ opId: 'op-1' }));
  });
});

describe('SelfUpdateOrchestrator helper completion observation', () => {
  test('a peer without the infrastructure label does not observe helper completion', async () => {
    const context = createContext();
    const resolveObservedHelperRuntime = vi.fn();
    const orchestrator = createOrchestrator({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      resolveObservedHelperRuntime,
    });
    const peer = createContainer({ id: 'ffeeddccbbaa', name: 'drydock-peer' });

    await expect(
      orchestrator.execute(context as never, peer as never, createLog(), 'op-peer'),
    ).resolves.toBe(true);

    expect(orchestrator.getSelfUpdateClassification(peer as never)).toBe('peer');
    expect(resolveObservedHelperRuntime).not.toHaveBeenCalled();
  });

  test('the current container with the infrastructure label does not observe helper completion', async () => {
    const context = createContext();
    const resolveObservedHelperRuntime = vi.fn();
    const orchestrator = createOrchestrator({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      resolveObservedHelperRuntime,
    });
    const self = createContainer({ labels: { 'dd.update.mode': 'infrastructure' } });

    await expect(
      orchestrator.execute(context as never, self as never, createLog(), 'op-self'),
    ).resolves.toBe(true);

    expect(orchestrator.getSelfUpdateClassification(self as never)).toBe('current');
    expect(resolveObservedHelperRuntime).not.toHaveBeenCalled();
  });

  test('a peer with the infrastructure label resolves the observed helper runtime', async () => {
    const context = createContext();
    const resolveObservedHelperRuntime = vi.fn().mockResolvedValue({
      dockerApi: context.dockerApi,
      networkMode: 'container:drydock-current-id',
    });
    const waitForObservedHelperCompletion = vi.fn().mockResolvedValue({ status: 'succeeded' });
    const orchestrator = createOrchestrator({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      resolveObservedHelperRuntime,
      waitForObservedHelperCompletion,
      finalizeObservedHelperOperation: vi.fn(),
    });
    const peer = createContainer({
      id: 'ffeeddccbbaa',
      name: 'socket-proxy',
      image: { name: 'tecnativa/docker-socket-proxy' },
      labels: { 'dd.update.mode': 'infrastructure' },
    });

    await expect(
      orchestrator.execute(context as never, peer as never, createLog(), 'op-infra'),
    ).resolves.toBe(true);

    expect(resolveObservedHelperRuntime).toHaveBeenCalledOnce();
    expect(waitForObservedHelperCompletion).toHaveBeenCalledOnce();
  });
});

describe('SelfUpdateOrchestrator identity scope', () => {
  test('an identical non-hex id is the current container even when the names differ', () => {
    expect(
      classify(createContainer({ id: 'same-id', name: 'web' }), { id: 'same-id', name: 'x' }),
    ).toBe('current');
  });

  test('a peer-scope lookup never consults the Docker-resolved identity', async () => {
    const resolveSelfContainerIdentity = vi
      .fn()
      .mockResolvedValue({ id: FULL_ID, name: 'drydock' });
    const orchestrator = createOrchestrator({ resolveSelfContainerIdentity });
    const candidate = createContainer();

    await expect(orchestrator.classifySelfUpdate(candidate as never, {}, 'peer')).resolves.toBe(
      'peer',
    );

    expect(resolveSelfContainerIdentity).not.toHaveBeenCalled();
    expect(orchestrator.getSelfUpdateClassification(candidate as never)).toBe('peer');
  });
});

describe('SelfUpdateOrchestrator watcher API classification', () => {
  test('a found identity classifies the candidate against it', async () => {
    const probeSelfContainerIdentity = vi
      .fn()
      .mockResolvedValue({ status: 'found', identity: { id: FULL_ID, name: 'drydock' } });
    const orchestrator = createOrchestrator({ probeSelfContainerIdentity });
    const candidate = createContainer();

    await expect(
      orchestrator.classifySelfUpdateOverWatcherApi(candidate as never, {}),
    ).resolves.toBe('current');
    expect(orchestrator.isSelfUpdate(candidate as never)).toBe(true);
  });

  test('a found identity that is someone else makes the candidate a peer', async () => {
    const probeSelfContainerIdentity = vi.fn().mockResolvedValue({
      status: 'found',
      identity: { id: 'ffeeddccbbaa99887766', name: 'other' },
    });
    const orchestrator = createOrchestrator({ probeSelfContainerIdentity });
    const candidate = createContainer();

    await expect(
      orchestrator.classifySelfUpdateOverWatcherApi(candidate as never, {}),
    ).resolves.toBe('peer');
  });

  test('a process proven absent from the daemon makes the candidate a peer without a lookup', async () => {
    const probeSelfContainerIdentity = vi.fn().mockResolvedValue({ status: 'absent' });
    const resolveSelfContainerIdentity = vi.fn();
    const orchestrator = createOrchestrator({
      probeSelfContainerIdentity,
      resolveSelfContainerIdentity,
    });
    const candidate = createContainer();

    await expect(
      orchestrator.classifySelfUpdateOverWatcherApi(candidate as never, {}),
    ).resolves.toBe('peer');
    expect(resolveSelfContainerIdentity).not.toHaveBeenCalled();
    expect(orchestrator.getSelfUpdateClassification(candidate as never)).toBe('peer');
  });

  test.each([
    ['an unknown probe', vi.fn().mockResolvedValue({ status: 'unknown' })],
    ['a failing probe', vi.fn().mockRejectedValue(new Error('daemon unreachable'))],
  ])('%s leaves the candidate indeterminate', async (_label, probeSelfContainerIdentity) => {
    const orchestrator = createOrchestrator({ probeSelfContainerIdentity });
    const candidate = createContainer();

    await expect(
      orchestrator.classifySelfUpdateOverWatcherApi(candidate as never, {}),
    ).resolves.toBe('indeterminate');
    expect(orchestrator.getSelfUpdateClassification(candidate as never)).toBe('indeterminate');
  });
});
