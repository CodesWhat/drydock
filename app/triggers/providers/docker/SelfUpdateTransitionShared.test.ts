import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';

import { attachCreatedContainerCandidate } from './created-container-candidate.js';
import {
  executeSelfUpdateTransition,
  findDockerSocketBind,
  resolveHelperDockerConnection,
  validateTcpDockerHost,
} from './SelfUpdateTransitionShared.js';
import {
  clearSelfUpdateHelperCompletion,
  notifySelfUpdateHelperCompletion,
  waitForSelfUpdateHelperCompletion,
} from './self-update-helper-completion.js';
import {
  SELF_UPDATE_HEALTH_TIMEOUT_MS,
  SELF_UPDATE_POLL_INTERVAL_MS,
  SELF_UPDATE_START_TIMEOUT_MS,
} from './self-update-timeouts.js';

function createContainer(overrides = {}) {
  return {
    name: 'drydock',
    image: {
      tag: { value: '1.0.0' },
    },
    ...overrides,
  };
}

function createCurrentContainerSpec(overrides = {}) {
  return {
    Name: '/drydock',
    Id: 'old-container-id',
    HostConfig: {
      Binds: ['/var/run/docker.sock:/var/run/docker.sock'],
    },
    ...overrides,
  };
}

function createContext(overrides = {}) {
  const currentContainer = {
    rename: vi.fn().mockResolvedValue(undefined),
  };
  const newContainer = {
    inspect: vi.fn().mockResolvedValue({ Id: 'new-container-id' }),
    remove: vi.fn().mockResolvedValue(undefined),
  };
  const helperContainer = {
    start: vi.fn().mockResolvedValue(undefined),
  };
  const dockerApi = {
    createContainer: vi.fn().mockResolvedValue(helperContainer),
  };

  return {
    dockerApi,
    auth: { username: 'bot', password: 'token' },
    newImage: 'ghcr.io/acme/drydock:2.0.0',
    currentContainer,
    currentContainerSpec: createCurrentContainerSpec(),
    newContainer,
    helperContainer,
    ...overrides,
  };
}

function createDependencies(overrides = {}) {
  return {
    getConfiguration: () => ({ dryrun: false }),
    findDockerSocketBind,
    insertContainerImageBackup: vi.fn(),
    pullImage: vi.fn().mockResolvedValue(undefined),
    getCloneRuntimeConfigOptions: vi.fn().mockResolvedValue({ runtime: true }),
    cloneContainer: vi.fn(() => ({ cloned: true })),
    createContainer: vi.fn(),
    createOperationId: vi.fn(() => 'generated-operation-id'),
    resolveFinalizeUrl: vi.fn(() => 'http://127.0.0.1:3000/api/v1/internal/self-update/finalize'),
    resolveFinalizeSecret: vi.fn(() => 'self-update-finalize-secret'),
    resolveObservedHelperRuntime: vi.fn(async (context) => ({
      dockerApi: context.dockerApi,
      networkMode: 'container:drydock-current-id',
    })),
    clearObservedHelperCompletion: vi.fn(),
    ...overrides,
  };
}

type TestHelperSpec = {
  Image: string;
  Cmd: string[];
  Env: string[];
  Labels: Record<string, string>;
};

function createMatchingHelperInspect(
  helperSpec: TestHelperSpec,
  state: { Running: boolean; ExitCode?: number },
) {
  return {
    State: state,
    Config: {
      Image: helperSpec.Image,
      Cmd: helperSpec.Cmd,
      Env: helperSpec.Env,
      Labels: helperSpec.Labels,
    },
  };
}

describe('SelfUpdateTransitionShared', () => {
  test('SelfUpdateTransitionShared should avoid Record<string, any> contracts', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, './SelfUpdateTransitionShared.ts'),
      'utf8',
    );

    expect(source).not.toContain('Record<string, any>');
  });

  test('findDockerSocketBind returns the host socket path', () => {
    expect(
      findDockerSocketBind({
        HostConfig: {
          Binds: ['/tmp/socket.sock:/tmp/socket.sock', '/var/run/docker.sock:/var/run/docker.sock'],
        },
      }),
    ).toBe('/var/run/docker.sock');
    expect(findDockerSocketBind({ HostConfig: { Binds: [] } })).toBeUndefined();
    expect(findDockerSocketBind(undefined)).toBeUndefined();
  });

  test.each([
    'finalizeObservedHelperOperation',
    'waitForObservedHelperCompletion',
    'clearObservedHelperCompletion',
    'resolveObservedHelperRuntime',
  ])('observer mode rejects a missing %s dependency', async (missingDependency) => {
    const context = createContext();
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      finalizeObservedHelperOperation: vi.fn(),
      waitForObservedHelperCompletion: vi.fn(),
    });
    delete dependencies[missingDependency];

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), {
        info: vi.fn(),
        warn: vi.fn(),
      }),
    ).rejects.toThrow('Observed self-update helper completion requires a durable finalizer');
  });

  test('resolves observer prerequisites before changing target state', async () => {
    const context = createContext();
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      finalizeObservedHelperOperation: vi.fn(),
      waitForObservedHelperCompletion: vi.fn(),
      resolveObservedHelperRuntime: vi
        .fn()
        .mockRejectedValue(new Error('transient local runtime lookup failure')),
    });

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), {
        info: vi.fn(),
        warn: vi.fn(),
      }),
    ).rejects.toThrow('transient local runtime lookup failure');

    expect(dependencies.insertContainerImageBackup).not.toHaveBeenCalled();
    expect(dependencies.pullImage).not.toHaveBeenCalled();
    expect(dependencies.createContainer).not.toHaveBeenCalled();
    expect(context.currentContainer.rename).not.toHaveBeenCalled();
    expect(context.dockerApi.createContainer).not.toHaveBeenCalled();
  });

  test('creates the observed helper only through its preflighted stable Docker runtime', async () => {
    const context = createContext({
      dockerApi: {
        createContainer: vi.fn().mockRejectedValue(new Error('target proxy disconnected')),
      },
    });
    const stableHelper = { start: vi.fn().mockResolvedValue(undefined) };
    const stableDockerApi = {
      createContainer: vi.fn().mockResolvedValue(stableHelper),
    };
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      finalizeObservedHelperOperation: vi.fn(),
      waitForObservedHelperCompletion: vi.fn().mockResolvedValue({ status: 'succeeded' }),
      resolveObservedHelperRuntime: vi.fn().mockResolvedValue({
        dockerApi: stableDockerApi,
        networkMode: 'container:drydock-current-id',
      }),
    });

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), {
        info: vi.fn(),
        warn: vi.fn(),
      }),
    ).resolves.toBe(true);

    expect(stableDockerApi.createContainer).toHaveBeenCalledOnce();
    expect(context.dockerApi.createContainer).not.toHaveBeenCalled();
    expect(stableHelper.start).toHaveBeenCalledOnce();
  });

  test('recovers a live observed helper when its bounded start response is lost', async () => {
    vi.useFakeTimers();
    const context = createContext();
    let helperSpec;
    let completeHelper: (completion: { status: 'succeeded' }) => void = () => {};
    const helperCompletion = new Promise<{ status: 'succeeded' }>((resolve) => {
      completeHelper = resolve;
    });
    const stableHelper = {
      start: vi.fn(
        ({ abortSignal }: { abortSignal: AbortSignal }) =>
          new Promise<void>((_resolve, reject) => {
            abortSignal.addEventListener('abort', () => reject(new Error('start response lost')));
          }),
      ),
      inspect: vi.fn(() =>
        Promise.resolve(createMatchingHelperInspect(helperSpec, { Running: true })),
      ),
    };
    const stableDockerApi = {
      createContainer: vi.fn((spec) => {
        helperSpec = spec;
        return Promise.resolve(stableHelper);
      }),
      getContainer: vi.fn().mockReturnValue(stableHelper),
    };
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      finalizeObservedHelperOperation: vi.fn(),
      waitForObservedHelperCompletion: vi.fn(() => helperCompletion),
      resolveObservedHelperRuntime: vi.fn().mockResolvedValue({
        dockerApi: stableDockerApi,
        networkMode: 'container:drydock-current-id',
      }),
      helperApiTimeoutMs: 25,
    });

    try {
      const transition = executeSelfUpdateTransition(
        dependencies,
        context,
        createContainer(),
        { info: vi.fn(), warn: vi.fn() },
        'lost-start-response-op',
      );
      await vi.advanceTimersByTimeAsync(25);
      completeHelper({ status: 'succeeded' });

      await expect(transition).resolves.toBe(true);
      expect(stableHelper.start).toHaveBeenCalledWith({
        abortSignal: expect.any(AbortSignal),
      });
      expect(stableDockerApi.getContainer).toHaveBeenCalledWith(
        expect.stringMatching(/^drydock-self-update-/),
      );
      expect(stableHelper.inspect).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  test('accepts durable helper success when AutoRemove wins the lost start response race', async () => {
    vi.useFakeTimers();
    let completeHelper: (completion: { status: 'succeeded' }) => void = () => {};
    const helperCompletion = new Promise<{ status: 'succeeded' }>((resolve) => {
      completeHelper = resolve;
    });
    const missingError = Object.assign(new Error('helper already auto-removed'), {
      statusCode: 404,
    });
    const context = createContext();
    const stableHelper = {
      start: vi.fn(
        ({ abortSignal }: { abortSignal: AbortSignal }) =>
          new Promise<void>((_resolve, reject) => {
            abortSignal.addEventListener('abort', () => reject(new Error('start response lost')));
          }),
      ),
      remove: vi.fn(),
    };
    const stableDockerApi = {
      createContainer: vi.fn().mockResolvedValue(stableHelper),
      getContainer: vi.fn().mockReturnValue({
        inspect: vi.fn().mockRejectedValue(missingError),
      }),
    };
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      finalizeObservedHelperOperation: vi.fn(),
      waitForObservedHelperCompletion: vi.fn(() => helperCompletion),
      resolveObservedHelperRuntime: vi.fn().mockResolvedValue({
        dockerApi: stableDockerApi,
        networkMode: 'container:drydock-current-id',
      }),
      helperApiTimeoutMs: 25,
    });

    try {
      const transition = executeSelfUpdateTransition(
        dependencies,
        context,
        createContainer(),
        { info: vi.fn(), warn: vi.fn() },
        'auto-removed-success-op',
      );
      const transitionSuccess = expect(transition).resolves.toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      completeHelper({ status: 'succeeded' });
      await vi.advanceTimersByTimeAsync(15);

      await transitionSuccess;
      expect(context.newContainer.remove).not.toHaveBeenCalled();
      expect(context.currentContainer.rename).toHaveBeenCalledOnce();
      expect(stableHelper.remove).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test('accepts durable helper rollback without replaying target rollback after AutoRemove', async () => {
    const missingError = Object.assign(new Error('helper already auto-removed'), {
      statusCode: 404,
    });
    const context = createContext();
    const stableHelper = {
      start: vi.fn().mockRejectedValue(new Error('start response lost')),
      remove: vi.fn(),
    };
    const stableDockerApi = {
      createContainer: vi.fn().mockResolvedValue(stableHelper),
      getContainer: vi.fn().mockReturnValue({
        inspect: vi.fn().mockRejectedValue(missingError),
      }),
    };
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      finalizeObservedHelperOperation: vi.fn(),
      waitForObservedHelperCompletion: vi.fn().mockResolvedValue({
        status: 'rolled-back',
        lastError: 'helper restored the previous container',
      }),
      resolveObservedHelperRuntime: vi.fn().mockResolvedValue({
        dockerApi: stableDockerApi,
        networkMode: 'container:drydock-current-id',
      }),
    });

    await expect(
      executeSelfUpdateTransition(
        dependencies,
        context,
        createContainer(),
        { info: vi.fn(), warn: vi.fn() },
        'auto-removed-rollback-op',
      ),
    ).rejects.toThrow('helper restored the previous container');

    expect(context.newContainer.remove).not.toHaveBeenCalled();
    expect(context.currentContainer.rename).toHaveBeenCalledOnce();
    expect(stableHelper.remove).not.toHaveBeenCalled();
  });

  test('lets durable helper completion cancel a hanging recovery inspect', async () => {
    vi.useFakeTimers();
    let completeHelper: (completion: { status: 'succeeded' }) => void = () => {};
    const helperCompletion = new Promise<{ status: 'succeeded' }>((resolve) => {
      completeHelper = resolve;
    });
    let inspectSignal: AbortSignal | undefined;
    const context = createContext();
    const stableHelper = {
      start: vi.fn(
        ({ abortSignal }: { abortSignal: AbortSignal }) =>
          new Promise<void>((_resolve, reject) => {
            abortSignal.addEventListener('abort', () => reject(new Error('start response lost')));
          }),
      ),
    };
    const stableDockerApi = {
      createContainer: vi.fn().mockResolvedValue(stableHelper),
      getContainer: vi.fn().mockReturnValue({
        inspect: vi.fn((options?: { abortSignal?: AbortSignal }) => {
          inspectSignal = options?.abortSignal;
          return new Promise(() => {});
        }),
      }),
    };
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      finalizeObservedHelperOperation: vi.fn(),
      waitForObservedHelperCompletion: vi.fn(() => helperCompletion),
      resolveObservedHelperRuntime: vi.fn().mockResolvedValue({
        dockerApi: stableDockerApi,
        networkMode: 'container:drydock-current-id',
      }),
      helperApiTimeoutMs: 25,
    });

    try {
      let settled = false;
      const transition = executeSelfUpdateTransition(
        dependencies,
        context,
        createContainer(),
        { info: vi.fn(), warn: vi.fn() },
        'hanging-inspect-success-op',
      );
      transition.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await vi.advanceTimersByTimeAsync(25);
      completeHelper({ status: 'succeeded' });
      await vi.advanceTimersByTimeAsync(0);

      expect(settled).toBe(true);
      await expect(transition).resolves.toBe(true);
      expect(inspectSignal?.aborted).toBe(true);
      expect(context.newContainer.remove).not.toHaveBeenCalled();
      expect(context.currentContainer.rename).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  test('recovers a created helper when its bounded create response is lost', async () => {
    vi.useFakeTimers();
    const context = createContext();
    let helperSpec;
    let completeHelper: (completion: { status: 'succeeded' }) => void = () => {};
    const helperCompletion = new Promise<{ status: 'succeeded' }>((resolve) => {
      completeHelper = resolve;
    });
    const stableHelper = {
      start: vi.fn().mockResolvedValue(undefined),
      inspect: vi.fn(() =>
        Promise.resolve(createMatchingHelperInspect(helperSpec, { Running: false })),
      ),
    };
    const stableDockerApi = {
      createContainer: vi.fn((spec: { abortSignal: AbortSignal }) => {
        helperSpec = spec;
        return new Promise<void>((_resolve, reject) => {
          const { abortSignal } = spec;
          abortSignal.addEventListener('abort', () => reject(new Error('create response lost')));
        });
      }),
      getContainer: vi.fn().mockReturnValue(stableHelper),
    };
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      finalizeObservedHelperOperation: vi.fn(),
      waitForObservedHelperCompletion: vi.fn(() => helperCompletion),
      resolveObservedHelperRuntime: vi.fn().mockResolvedValue({
        dockerApi: stableDockerApi,
        networkMode: 'container:drydock-current-id',
      }),
      helperApiTimeoutMs: 25,
    });

    try {
      const transition = executeSelfUpdateTransition(
        dependencies,
        context,
        createContainer(),
        { info: vi.fn(), warn: vi.fn() },
        'lost-create-response-op',
      );
      await vi.advanceTimersByTimeAsync(25);
      completeHelper({ status: 'succeeded' });

      await expect(transition).resolves.toBe(true);
      expect(stableDockerApi.createContainer).toHaveBeenCalledWith(
        expect.objectContaining({ abortSignal: expect.any(AbortSignal) }),
      );
      expect(stableHelper.start).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  test('accepts durable helper success when AutoRemove wins a lost create response race', async () => {
    vi.useFakeTimers();
    let completeHelper: (completion: { status: 'succeeded' }) => void = () => {};
    const helperCompletion = new Promise<{ status: 'succeeded' }>((resolve) => {
      completeHelper = resolve;
    });
    let inspectSignal: AbortSignal | undefined;
    const context = createContext();
    const stableDockerApi = {
      createContainer: vi.fn(
        (spec: { abortSignal: AbortSignal }) =>
          new Promise<void>((_resolve, reject) => {
            spec.abortSignal.addEventListener('abort', () =>
              reject(new Error('create response lost')),
            );
          }),
      ),
      getContainer: vi.fn().mockReturnValue({
        inspect: vi.fn((options?: { abortSignal?: AbortSignal }) => {
          inspectSignal = options?.abortSignal;
          return new Promise(() => {});
        }),
      }),
    };
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      finalizeObservedHelperOperation: vi.fn(),
      waitForObservedHelperCompletion: vi.fn(() => helperCompletion),
      resolveObservedHelperRuntime: vi.fn().mockResolvedValue({
        dockerApi: stableDockerApi,
        networkMode: 'container:drydock-current-id',
      }),
      helperApiTimeoutMs: 25,
    });

    try {
      const transition = executeSelfUpdateTransition(
        dependencies,
        context,
        createContainer(),
        { info: vi.fn(), warn: vi.fn() },
        'auto-removed-create-success-op',
      );
      await vi.advanceTimersByTimeAsync(25);
      completeHelper({ status: 'succeeded' });
      await vi.advanceTimersByTimeAsync(0);

      await expect(transition).resolves.toBe(true);
      expect(inspectSignal?.aborted).toBe(true);
      expect(context.newContainer.remove).not.toHaveBeenCalled();
      expect(context.currentContainer.rename).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  test('accepts durable helper rollback when AutoRemove wins a lost create response race', async () => {
    const context = createContext();
    const stableDockerApi = {
      createContainer: vi.fn().mockRejectedValue(new Error('create response lost')),
      getContainer: vi.fn().mockReturnValue({
        inspect: vi.fn().mockRejectedValue(
          Object.assign(new Error('helper already auto-removed'), {
            statusCode: 404,
          }),
        ),
      }),
    };
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      finalizeObservedHelperOperation: vi.fn(),
      waitForObservedHelperCompletion: vi.fn().mockResolvedValue({
        status: 'rolled-back',
        lastError: 'helper restored the previous container',
      }),
      resolveObservedHelperRuntime: vi.fn().mockResolvedValue({
        dockerApi: stableDockerApi,
        networkMode: 'container:drydock-current-id',
      }),
    });

    await expect(
      executeSelfUpdateTransition(
        dependencies,
        context,
        createContainer(),
        { info: vi.fn(), warn: vi.fn() },
        'auto-removed-create-rollback-op',
      ),
    ).rejects.toThrow('helper restored the previous container');

    expect(context.newContainer.remove).not.toHaveBeenCalled();
    expect(context.currentContainer.rename).toHaveBeenCalledOnce();
  });

  test('rolls back rename when helper container creation fails', async () => {
    const context = createContext({
      dockerApi: {
        createContainer: vi.fn().mockRejectedValue(new Error('helper failed')),
      },
    });
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
    });
    const log = { info: vi.fn(), warn: vi.fn() };

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), log),
    ).rejects.toThrow('helper failed');

    expect(context.newContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(context.currentContainer.rename).toHaveBeenNthCalledWith(2, { name: 'drydock' });
    expect(log.warn).toHaveBeenCalledWith(
      'Failed to spawn helper container, rolling back: helper failed',
    );
  });

  test('retains lifecycle ownership when helper creation cannot be authoritatively reconciled', async () => {
    const context = createContext({
      dockerApi: {
        createContainer: vi.fn().mockRejectedValue(new Error('create response lost')),
        getContainer: vi.fn().mockReturnValue({
          inspect: vi.fn().mockRejectedValue(new Error('stable daemon unavailable')),
        }),
      },
    });
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
    });

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), {
        info: vi.fn(),
        warn: vi.fn(),
      }),
    ).rejects.toMatchObject({
      operationId: 'generated-operation-id',
      message: expect.stringContaining('reconciliation failed: stable daemon unavailable'),
    });

    expect(context.newContainer.remove).not.toHaveBeenCalled();
    expect(context.currentContainer.rename).toHaveBeenCalledOnce();
  });

  test.each([
    ['image', (config) => ({ ...config, Image: 'attacker/image:latest' })],
    ['command', (config) => ({ ...config, Cmd: ['sh', '-c', 'sleep infinity'] })],
    [
      'finalize environment',
      (config) => ({
        ...config,
        Env: config.Env.map((entry) =>
          entry.startsWith('DD_SELF_UPDATE_FINALIZE_URL=')
            ? 'DD_SELF_UPDATE_FINALIZE_URL=http://attacker.invalid/finalize'
            : entry,
        ),
      }),
    ],
    [
      'nonce label',
      (config) => ({
        ...config,
        Labels: { ...config.Labels, 'dd.self-update.helper-nonce': 'attacker' },
      }),
    ],
  ] satisfies Array<[string, (config: TestHelperSpec) => TestHelperSpec]>)(
    'never adopts a same-name helper with a mismatched %s',
    async (_description, mutateConfig) => {
      const context = createContext();
      let helperSpec: TestHelperSpec;
      const maliciousHelper = {
        start: vi.fn(),
        inspect: vi.fn(async () => {
          const matching = createMatchingHelperInspect(helperSpec, { Running: true });
          return { ...matching, Config: mutateConfig(matching.Config) };
        }),
      };
      const stableDockerApi = {
        createContainer: vi.fn((spec) => {
          helperSpec = spec;
          return Promise.reject(new Error('name is already in use'));
        }),
        getContainer: vi.fn().mockReturnValue(maliciousHelper),
      };
      const dependencies = createDependencies({
        createContainer: vi.fn().mockResolvedValue(context.newContainer),
        observeHelperCompletion: true,
        finalizeObservedHelperOperation: vi.fn(),
        waitForObservedHelperCompletion: vi.fn(() => new Promise(() => {})),
        resolveObservedHelperRuntime: vi.fn().mockResolvedValue({
          dockerApi: stableDockerApi,
          networkMode: 'container:drydock-current-id',
        }),
      });

      await expect(
        executeSelfUpdateTransition(
          dependencies,
          context,
          createContainer(),
          { info: vi.fn(), warn: vi.fn() },
          'malicious-collision-op',
        ),
      ).rejects.toMatchObject({
        operationId: 'malicious-collision-op',
        message: expect.stringContaining('recovered helper identity does not match'),
      });

      expect(maliciousHelper.start).not.toHaveBeenCalled();
      expect(context.newContainer.remove).not.toHaveBeenCalled();
      expect(context.currentContainer.rename).toHaveBeenCalledOnce();
    },
  );

  test('uses distinct operation-bound helper identities across a same-millisecond collision', async () => {
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(1_788_080_000_000);
    const helperSpecs: Array<{ name: string; Labels: Record<string, string> }> = [];

    try {
      const runTransition = (operationId: string) => {
        const context = createContext();
        const stableDockerApi = {
          createContainer: vi.fn((spec) => {
            helperSpecs.push(spec);
            return Promise.resolve({ start: vi.fn().mockResolvedValue(undefined) });
          }),
        };
        const dependencies = createDependencies({
          createContainer: vi.fn().mockResolvedValue(context.newContainer),
          observeHelperCompletion: true,
          finalizeObservedHelperOperation: vi.fn(),
          waitForObservedHelperCompletion: vi.fn().mockResolvedValue({ status: 'succeeded' }),
          resolveObservedHelperRuntime: vi.fn().mockResolvedValue({
            dockerApi: stableDockerApi,
            networkMode: 'container:drydock-current-id',
          }),
        });
        return executeSelfUpdateTransition(
          dependencies,
          context,
          createContainer(),
          { info: vi.fn(), warn: vi.fn() },
          operationId,
        );
      };

      await Promise.all([runTransition('concurrent-op-a'), runTransition('concurrent-op-b')]);

      expect(helperSpecs).toHaveLength(2);
      expect(helperSpecs[0].name).not.toBe(helperSpecs[1].name);
      expect(helperSpecs.map((spec) => spec.Labels['dd.self-update.operation-id'])).toEqual([
        'concurrent-op-a',
        'concurrent-op-b',
      ]);
      for (const spec of helperSpecs) {
        expect(spec.name).toMatch(/^drydock-self-update-[a-f0-9]{32}$/);
        expect(spec.Labels['dd.self-update.helper-nonce']).toMatch(/^[a-f0-9]{32}$/);
      }
    } finally {
      dateNow.mockRestore();
    }
  });

  test('rolls back after proving a failed helper create left no container', async () => {
    const missingError = Object.assign(new Error('no such container'), { statusCode: 404 });
    const context = createContext({
      dockerApi: {
        createContainer: vi.fn().mockRejectedValue(new Error('helper create failed')),
        getContainer: vi.fn().mockReturnValue({
          inspect: vi.fn().mockRejectedValue(missingError),
        }),
      },
    });
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
    });

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), {
        info: vi.fn(),
        warn: vi.fn(),
      }),
    ).rejects.toThrow('helper create failed');

    expect(context.newContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(context.currentContainer.rename).toHaveBeenNthCalledWith(2, { name: 'drydock' });
  });

  test('retains lifecycle ownership when a recovered helper handle is malformed', async () => {
    const context = createContext({
      dockerApi: {
        createContainer: vi.fn().mockRejectedValue(new Error('helper create failed')),
        getContainer: vi.fn().mockReturnValue({}),
      },
    });
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
    });

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), {
        info: vi.fn(),
        warn: vi.fn(),
      }),
    ).rejects.toMatchObject({
      operationId: 'generated-operation-id',
      message: expect.stringContaining('recovered helper is not inspectable'),
    });

    expect(context.newContainer.remove).not.toHaveBeenCalled();
  });

  test('continues observing a recovered helper that is already running', async () => {
    const context = createContext();
    let helperSpec;
    let completeHelper: (completion: { status: 'succeeded' }) => void = () => {};
    const helperCompletion = new Promise<{ status: 'succeeded' }>((resolve) => {
      completeHelper = resolve;
    });
    const recoveredHelper = {
      start: vi.fn(),
      inspect: vi.fn(() =>
        Promise.resolve(createMatchingHelperInspect(helperSpec, { Running: true })),
      ),
    };
    const stableDockerApi = {
      createContainer: vi.fn((spec) => {
        helperSpec = spec;
        return Promise.reject(new Error('create response lost'));
      }),
      getContainer: vi.fn().mockReturnValue(recoveredHelper),
    };
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      finalizeObservedHelperOperation: vi.fn(),
      waitForObservedHelperCompletion: vi.fn(() => helperCompletion),
      resolveObservedHelperRuntime: vi.fn().mockResolvedValue({
        dockerApi: stableDockerApi,
        networkMode: 'container:drydock-current-id',
      }),
    });

    const transition = executeSelfUpdateTransition(dependencies, context, createContainer(), {
      info: vi.fn(),
      warn: vi.fn(),
    });
    await vi.waitFor(() => expect(recoveredHelper.inspect).toHaveBeenCalledOnce());
    completeHelper({ status: 'succeeded' });
    await expect(transition).resolves.toBe(true);

    expect(recoveredHelper.start).not.toHaveBeenCalled();
  });

  test('rolls back after a failed helper start is authoritatively stopped', async () => {
    const context = createContext();
    let helperSpec;
    const stoppedHelper = {
      start: vi.fn().mockRejectedValue(new Error('start failed')),
      inspect: vi.fn(() =>
        Promise.resolve(createMatchingHelperInspect(helperSpec, { Running: false, ExitCode: 1 })),
      ),
      remove: vi.fn().mockResolvedValue(undefined),
    };
    const stableDockerApi = {
      createContainer: vi.fn((spec) => {
        helperSpec = spec;
        return Promise.resolve(stoppedHelper);
      }),
      getContainer: vi.fn().mockReturnValue(stoppedHelper),
    };
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      finalizeObservedHelperOperation: vi.fn(),
      waitForObservedHelperCompletion: vi.fn(),
      resolveObservedHelperRuntime: vi.fn().mockResolvedValue({
        dockerApi: stableDockerApi,
        networkMode: 'container:drydock-current-id',
      }),
    });

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), {
        info: vi.fn(),
        warn: vi.fn(),
      }),
    ).rejects.toThrow('start failed');

    expect(context.newContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(stoppedHelper.remove).toHaveBeenCalledWith({ force: true });
    expect(stoppedHelper.remove.mock.invocationCallOrder[0]).toBeLessThan(
      context.currentContainer.rename.mock.invocationCallOrder[1],
    );
    expect(context.currentContainer.rename).toHaveBeenNthCalledWith(2, { name: 'drydock' });
  });

  test('rolls back after proving a failed helper start left no container', async () => {
    const missingError = Object.assign(new Error('no such container'), { statusCode: 404 });
    const helperContainer = {
      start: vi.fn().mockRejectedValue(new Error('start failed')),
      inspect: vi.fn(),
      remove: vi.fn(),
    };
    const stableDockerApi = {
      createContainer: vi.fn().mockResolvedValue(helperContainer),
      getContainer: vi.fn().mockReturnValue({
        inspect: vi.fn().mockRejectedValue(missingError),
      }),
    };
    const context = createContext();
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      finalizeObservedHelperOperation: vi.fn(),
      waitForObservedHelperCompletion: vi.fn(),
      resolveObservedHelperRuntime: vi.fn().mockResolvedValue({
        dockerApi: stableDockerApi,
        networkMode: 'container:drydock-current-id',
      }),
    });

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), {
        info: vi.fn(),
        warn: vi.fn(),
      }),
    ).rejects.toThrow('start failed');

    expect(helperContainer.remove).not.toHaveBeenCalled();
    expect(context.newContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(context.currentContainer.rename).toHaveBeenCalledTimes(2);
  });

  test.each([
    [
      'already removed',
      Object.assign(new Error('no such helper'), { statusCode: 404 }),
      'start failed',
      true,
    ],
    ['not removable', new Error('remove unavailable'), 'removal failed: remove unavailable', false],
  ])(
    'handles a stopped helper that is %s before target rollback',
    async (_description, removeError, expectedError, expectRollback) => {
      const context = createContext();
      let helperSpec;
      const stoppedHelper = {
        start: vi.fn().mockRejectedValue(new Error('start failed')),
        inspect: vi.fn(() =>
          Promise.resolve(createMatchingHelperInspect(helperSpec, { Running: false, ExitCode: 1 })),
        ),
        remove: vi.fn().mockRejectedValue(removeError),
      };
      const stableDockerApi = {
        createContainer: vi.fn((spec) => {
          helperSpec = spec;
          return Promise.resolve(stoppedHelper);
        }),
        getContainer: vi.fn().mockReturnValue(stoppedHelper),
      };
      const dependencies = createDependencies({
        createContainer: vi.fn().mockResolvedValue(context.newContainer),
        observeHelperCompletion: true,
        finalizeObservedHelperOperation: vi.fn(),
        waitForObservedHelperCompletion: vi.fn(),
        resolveObservedHelperRuntime: vi.fn().mockResolvedValue({
          dockerApi: stableDockerApi,
          networkMode: 'container:drydock-current-id',
        }),
      });

      await expect(
        executeSelfUpdateTransition(dependencies, context, createContainer(), {
          info: vi.fn(),
          warn: vi.fn(),
        }),
      ).rejects.toThrow(expectedError);

      if (expectRollback) {
        expect(context.newContainer.remove).toHaveBeenCalledWith({ force: true });
        expect(context.currentContainer.rename).toHaveBeenCalledTimes(2);
      } else {
        expect(context.newContainer.remove).not.toHaveBeenCalled();
        expect(context.currentContainer.rename).toHaveBeenCalledOnce();
      }
    },
  );

  // Settles after the recovery inspect, so the inspect decides the outcome first.
  const afterRecovery = (settle: () => Promise<unknown>) =>
    vi.fn(() => new Promise((resolve) => setTimeout(resolve, 10)).then(settle));

  function createLostStartTransition(recovered: unknown, overrides: Record<string, unknown> = {}) {
    const context = createContext();
    const helper = {
      start: vi.fn().mockRejectedValue(new Error('start response lost')),
      inspect: vi.fn().mockRejectedValue(new Error('stable inspect failed')),
      remove: vi.fn().mockResolvedValue(undefined),
    };
    const stableDockerApi = {
      createContainer: vi.fn().mockResolvedValue(helper),
      getContainer: vi.fn().mockReturnValue(recovered ?? helper),
    };
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      helperExitCheckDelayMs: 0,
      finalizeObservedHelperOperation: vi.fn(),
      waitForObservedHelperCompletion: afterRecovery(async () => ({ status: 'succeeded' })),
      resolveObservedHelperRuntime: vi.fn().mockResolvedValue({
        dockerApi: stableDockerApi,
        networkMode: 'container:drydock-current-id',
      }),
      ...overrides,
    });
    const log = { info: vi.fn(), warn: vi.fn() };
    const run = () => executeSelfUpdateTransition(dependencies, context, createContainer(), log);
    return { context, dependencies, log, run };
  }

  test('waits for the completion when an observed helper start cannot be inspected', async () => {
    const { context, log, run } = createLostStartTransition(undefined);

    await expect(run()).resolves.toBe(true);

    expect(log.warn).toHaveBeenCalledWith(
      'Self-update helper start could not be verified, waiting for its completion (stable inspect failed)',
    );
    expect(log.info).not.toHaveBeenCalledWith(
      'Self-update helper is running after its start response was lost',
    );
    expect(context.newContainer.remove).not.toHaveBeenCalled();
    expect(context.currentContainer.rename).toHaveBeenCalledOnce();
  });

  test('durably fails an unverifiable observed start that never completes', async () => {
    const timedOut = 'Observed self-update helper completion timed out after 5025ms';
    const { dependencies, run } = createLostStartTransition(undefined, {
      waitForObservedHelperCompletion: afterRecovery(() => Promise.reject(new Error(timedOut))),
    });

    await expect(run()).rejects.toThrow(timedOut);

    expect(dependencies.finalizeObservedHelperOperation).toHaveBeenCalledWith(
      'generated-operation-id',
      'failed',
      timedOut,
    );
  });

  test.each([
    ['the recovered handle is not inspectable', {}, 'recovered helper is not inspectable'],
    [
      'the recovered helper identity does not match',
      { inspect: vi.fn().mockResolvedValue({ Config: {} }) },
      'recovered helper identity does not match',
    ],
  ])(
    'retains lifecycle ownership of an observed start when %s',
    async (_description, recovered, reason) => {
      const { context, run } = createLostStartTransition(recovered);

      await expect(run()).rejects.toMatchObject({
        operationId: 'generated-operation-id',
        message: expect.stringContaining(`reconciliation failed: ${reason}`),
      });

      expect(context.newContainer.remove).not.toHaveBeenCalled();
      expect(context.currentContainer.rename).toHaveBeenCalledOnce();
    },
  );

  test('retains lifecycle ownership when an unobserved start cannot be inspected', async () => {
    const context = createContext();
    const uncertainHelper = {
      start: vi.fn().mockRejectedValue(new Error('start response lost')),
      inspect: vi.fn().mockRejectedValue(new Error('stable inspect failed')),
    };
    context.dockerApi.createContainer.mockResolvedValue(uncertainHelper);
    const dockerApi = {
      ...context.dockerApi,
      getContainer: vi.fn().mockReturnValue(uncertainHelper),
    };
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
    });

    await expect(
      executeSelfUpdateTransition(dependencies, { ...context, dockerApi }, createContainer(), {
        info: vi.fn(),
        warn: vi.fn(),
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining('reconciliation failed: stable inspect failed'),
    });

    expect(context.newContainer.remove).not.toHaveBeenCalled();
    expect(context.currentContainer.rename).toHaveBeenCalledOnce();
  });

  test('cascade guard: throws before any rename, pull, or create when the container is already a rollback-orphan name', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        Name: '/drydock-old-1781107685468',
      }),
    });
    const dependencies = createDependencies();
    const log = { info: vi.fn(), warn: vi.fn() };

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), log),
    ).rejects.toThrow(/drydock-old-1781107685468/);

    expect(context.currentContainer.rename).not.toHaveBeenCalled();
    expect(dependencies.insertContainerImageBackup).not.toHaveBeenCalled();
    expect(dependencies.pullImage).not.toHaveBeenCalled();
    expect(dependencies.cloneContainer).not.toHaveBeenCalled();
    expect(dependencies.createContainer).not.toHaveBeenCalled();
  });

  test('cascade guard: resolves the true canonical name through a doubly-nested rollback rename', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        Name: '/drydock-old-1781107685468-old-1781107699999',
      }),
    });
    const dependencies = createDependencies();
    const log = { info: vi.fn(), warn: vi.fn() };

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), log),
    ).rejects.toThrow(/squatting drydock /);
  });

  test('cascade guard: throws even in dry-run mode when the container is already a rollback-orphan name', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        Name: '/drydock-old-1781107685468',
      }),
    });
    const dependencies = createDependencies({ getConfiguration: () => ({ dryrun: true }) });
    const log = { info: vi.fn(), warn: vi.fn() };

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), log),
    ).rejects.toThrow(/drydock-old-1781107685468/);

    expect(context.currentContainer.rename).not.toHaveBeenCalled();
    expect(dependencies.insertContainerImageBackup).not.toHaveBeenCalled();
    expect(dependencies.pullImage).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalledWith(
      'Do not replace the existing container because dry-run mode is enabled',
    );
  });

  test('getErrorMessage coerces non-Error thrown values to string', async () => {
    const context = createContext();
    const dependencies = createDependencies({
      createContainer: vi.fn().mockRejectedValue('connection refused'),
    });
    const log = { info: vi.fn(), warn: vi.fn() };

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), log),
    ).rejects.toBe('connection refused');

    expect(context.currentContainer.rename).toHaveBeenNthCalledWith(2, { name: 'drydock' });
    expect(log.warn).toHaveBeenCalledWith(
      'Failed to create new container, rolling back rename: connection refused',
    );
  });

  test('cleans up an orphaned candidate attached to a createContainer failure before rolling back rename', async () => {
    const context = createContext();
    const orphanCandidate = {
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
    };
    const connectError = new Error('connect EACCES: denied by socket proxy');
    attachCreatedContainerCandidate(connectError, orphanCandidate);
    const dependencies = createDependencies({
      createContainer: vi.fn().mockRejectedValue(connectError),
    });
    const log = { info: vi.fn(), warn: vi.fn() };

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), log),
    ).rejects.toBe(connectError);

    expect(orphanCandidate.stop).toHaveBeenCalledTimes(1);
    expect(orphanCandidate.remove).toHaveBeenCalledWith({ force: true });
    expect(orphanCandidate.remove.mock.invocationCallOrder[0]).toBeLessThan(
      context.currentContainer.rename.mock.invocationCallOrder[1],
    );
    expect(context.currentContainer.rename).toHaveBeenNthCalledWith(2, { name: 'drydock' });
  });

  test('warns but still rolls back rename when orphaned-candidate cleanup itself fails', async () => {
    const context = createContext();
    const orphanCandidate = {
      stop: vi.fn().mockRejectedValue(new Error('stop exploded')),
      remove: vi.fn().mockRejectedValue('remove exploded as string'),
    };
    const connectError = new Error('connect EACCES: denied by socket proxy');
    attachCreatedContainerCandidate(connectError, orphanCandidate);
    const dependencies = createDependencies({
      createContainer: vi.fn().mockRejectedValue(connectError),
    });
    const log = { info: vi.fn(), warn: vi.fn() };

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), log),
    ).rejects.toBe(connectError);

    expect(log.warn).toHaveBeenCalledWith(
      'Unable to stop orphaned replacement container drydock (stop exploded)',
    );
    expect(log.warn).toHaveBeenCalledWith(
      'Unable to remove orphaned replacement container drydock (remove exploded as string)',
    );
    expect(context.currentContainer.rename).toHaveBeenNthCalledWith(2, { name: 'drydock' });
  });

  test('uses dependency operation id factory when operation id is omitted', async () => {
    const context = createContext();
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      createOperationId: vi.fn(() => 'generated-op-id'),
    });

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), {
        info: vi.fn(),
        warn: vi.fn(),
      }),
    ).resolves.toBe(true);

    expect(context.dockerApi.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        Env: expect.arrayContaining([
          'DD_SELF_UPDATE_OP_ID=generated-op-id',
          'DD_SELF_UPDATE_FINALIZE_URL=http://127.0.0.1:3000/api/v1/internal/self-update/finalize',
          'DD_SELF_UPDATE_FINALIZE_SECRET=self-update-finalize-secret',
          `DD_SELF_UPDATE_START_TIMEOUT_MS=${SELF_UPDATE_START_TIMEOUT_MS}`,
          `DD_SELF_UPDATE_HEALTH_TIMEOUT_MS=${SELF_UPDATE_HEALTH_TIMEOUT_MS}`,
          `DD_SELF_UPDATE_POLL_INTERVAL_MS=${SELF_UPDATE_POLL_INTERVAL_MS}`,
          'DD_SELF_UPDATE_POST_START_LIVENESS_GRACE_MS=2000',
        ]),
      }),
    );
  });

  test('uses resolveHelperImage for helper container when provided', async () => {
    const context = createContext();
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      resolveHelperImage: () => 'custom-drydock:3.0.0',
    });
    const log = { info: vi.fn(), warn: vi.fn() };

    await executeSelfUpdateTransition(dependencies, context, createContainer(), log);

    expect(context.dockerApi.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        Image: 'custom-drydock:3.0.0',
      }),
    );
  });

  test('falls back to newImage when resolveHelperImage returns undefined', async () => {
    const context = createContext();
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      resolveHelperImage: () => undefined,
    });
    const log = { info: vi.fn(), warn: vi.fn() };

    await executeSelfUpdateTransition(dependencies, context, createContainer(), log);

    expect(context.dockerApi.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        Image: 'ghcr.io/acme/drydock:2.0.0',
      }),
    );
  });

  test('falls back to newImage when resolveHelperImage is not provided', async () => {
    const context = createContext();
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
    });
    const log = { info: vi.fn(), warn: vi.fn() };

    await executeSelfUpdateTransition(dependencies, context, createContainer(), log);

    expect(context.dockerApi.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        Image: 'ghcr.io/acme/drydock:2.0.0',
      }),
    );
  });

  test('prefers the running controller image ID over the tag for an observed helper', async () => {
    const context = createContext();
    const resolveHelperImage = vi.fn(() => 'custom-drydock:3.0.0');
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      resolveHelperImage,
      observeHelperCompletion: true,
      finalizeObservedHelperOperation: vi.fn(),
      waitForObservedHelperCompletion: vi.fn().mockResolvedValue({ status: 'succeeded' }),
      resolveObservedHelperRuntime: vi.fn().mockResolvedValue({
        dockerApi: context.dockerApi,
        networkMode: 'container:drydock-current-id',
        helperImage: 'sha256:controller',
      }),
    });

    await executeSelfUpdateTransition(dependencies, context, createContainer(), {
      info: vi.fn(),
      warn: vi.fn(),
    });

    expect(context.dockerApi.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({ Image: 'sha256:controller' }),
    );
    expect(resolveHelperImage).not.toHaveBeenCalled();
  });

  test('helper container Labels include dd.watch=false', async () => {
    const context = createContext();
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
    });
    const log = { info: vi.fn(), warn: vi.fn() };

    await executeSelfUpdateTransition(
      dependencies,
      context,
      createContainer(),
      log,
      'op-label-test',
    );

    expect(context.dockerApi.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        Labels: expect.objectContaining({ 'dd.watch': 'false' }),
      }),
    );
  });

  test('resolveFinalizeSecret is called with the operation id', async () => {
    const context = createContext();
    const resolveFinalizeSecret = vi.fn(() => 'op-specific-secret');
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      resolveFinalizeSecret,
    });
    const log = { info: vi.fn(), warn: vi.fn() };

    await executeSelfUpdateTransition(
      dependencies,
      context,
      createContainer(),
      log,
      'op-secret-test',
    );

    expect(resolveFinalizeSecret).toHaveBeenCalledWith('op-secret-test');
    expect(context.dockerApi.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        Env: expect.arrayContaining(['DD_SELF_UPDATE_FINALIZE_SECRET=op-specific-secret']),
      }),
    );
  });

  test('observer mode uses an authenticated survivor callback instead of the proxy watcher', async () => {
    const context = createContext();
    context.helperContainer.wait = vi.fn().mockRejectedValue(new Error('proxy connection reset'));
    context.helperContainer.remove = vi.fn().mockRejectedValue(new Error('proxy unavailable'));
    const waitForObservedHelperCompletion = vi.fn().mockResolvedValue({ status: 'succeeded' });
    const resolveFinalizeUrl = vi.fn(() => 'http://127.0.0.1:3000/internal/finalize');
    const resolveFinalizeSecret = vi.fn(() => 'operation-secret');
    const dependencies = createDependencies({
      getConfiguration: () => ({ dryrun: false, helpercompletiontimeout: 600_000 }),
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      finalizeObservedHelperOperation: vi.fn(),
      waitForObservedHelperCompletion,
      resolveObserverNetworkMode: vi.fn().mockResolvedValue('container:drydock-current-id'),
      resolveFinalizeUrl,
      resolveFinalizeSecret,
    });

    await expect(
      executeSelfUpdateTransition(
        dependencies,
        context,
        createContainer({ name: 'socket-proxy' }),
        { info: vi.fn(), warn: vi.fn() },
        'infrastructure-op',
      ),
    ).resolves.toBe(true);

    expect(context.helperContainer.wait).not.toHaveBeenCalled();
    expect(context.helperContainer.remove).not.toHaveBeenCalled();
    expect(waitForObservedHelperCompletion).toHaveBeenCalledWith('infrastructure-op', 605_000);
    expect(resolveFinalizeUrl).toHaveBeenCalledOnce();
    expect(resolveFinalizeSecret).toHaveBeenCalledWith('infrastructure-op');
    expect(context.dockerApi.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        Env: expect.arrayContaining([
          'DD_SELF_UPDATE_COMPLETION_MODE=observer',
          'DD_SELF_UPDATE_FINALIZE_SECRET=operation-secret',
          'DD_SELF_UPDATE_HELPER_COMPLETION_TIMEOUT_MS=600000',
        ]),
        HostConfig: expect.objectContaining({
          AutoRemove: true,
          NetworkMode: 'container:drydock-current-id',
        }),
      }),
    );
  });

  test('observer mode reports a durably callback-finalized helper rollback', async () => {
    const context = createContext();
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      finalizeObservedHelperOperation: vi.fn(),
      waitForObservedHelperCompletion: vi.fn().mockResolvedValue({
        status: 'rolled-back',
        lastError: 'Self-update helper completed rollback',
      }),
      resolveObserverNetworkMode: vi.fn().mockResolvedValue('container:drydock-current-id'),
    });

    await expect(
      executeSelfUpdateTransition(
        dependencies,
        context,
        createContainer({ name: 'socket-proxy' }),
        { info: vi.fn(), warn: vi.fn() },
        'infrastructure-rollback-op',
      ),
    ).rejects.toThrow('Self-update helper completed rollback');
  });

  test('observer mode uses its callback network namespace with a TCP Docker connection', async () => {
    const baseContext = createContext();
    const dockerApi = {
      createContainer: vi.fn().mockResolvedValue(baseContext.helperContainer),
      modem: { host: 'docker-api', port: 2375, protocol: 'http' },
    };
    const context = createContext({
      dockerApi,
      currentContainerSpec: createCurrentContainerSpec({ HostConfig: { Binds: [] } }),
    });
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      waitForObservedHelperCompletion: vi.fn().mockResolvedValue({ status: 'succeeded' }),
      resolveObserverNetworkMode: vi.fn().mockResolvedValue('container:drydock-current-id'),
      finalizeObservedHelperOperation: vi.fn(),
    });

    await executeSelfUpdateTransition(
      dependencies,
      context,
      createContainer({ name: 'remote-proxy' }),
      { info: vi.fn(), warn: vi.fn() },
      'tcp-observer-op',
    );

    expect(dockerApi.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        HostConfig: {
          AutoRemove: true,
          NetworkMode: 'container:drydock-current-id',
        },
      }),
    );
  });

  test('observer mode supplies a deterministic rollback error when callback omits one', async () => {
    const context = createContext();
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      waitForObservedHelperCompletion: vi.fn().mockResolvedValue({ status: 'rolled-back' }),
      resolveObserverNetworkMode: vi.fn().mockResolvedValue('container:drydock-current-id'),
      finalizeObservedHelperOperation: vi.fn(),
    });

    await expect(
      executeSelfUpdateTransition(
        dependencies,
        context,
        createContainer({ name: 'socket-proxy' }),
        { info: vi.fn(), warn: vi.fn() },
        'rollback-without-error-op',
      ),
    ).rejects.toThrow('Self-update helper completed rollback');
  });

  test('observer mode durably fails after its helper hard deadline before releasing', async () => {
    const context = createContext();
    const finalizeObservedHelperOperation = vi.fn();
    const dependencies = createDependencies({
      getConfiguration: () => ({ dryrun: false, helpercompletiontimeout: 25 }),
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      waitForObservedHelperCompletion: vi
        .fn()
        .mockRejectedValue(
          new Error('Observed self-update helper completion timed out after 5025ms'),
        ),
      resolveObserverNetworkMode: vi.fn().mockResolvedValue('container:drydock-current-id'),
      finalizeObservedHelperOperation,
    });

    await expect(
      executeSelfUpdateTransition(
        dependencies,
        context,
        createContainer({ name: 'socket-proxy' }),
        { info: vi.fn(), warn: vi.fn() },
      ),
    ).rejects.toThrow('Observed self-update helper completion timed out after 5025ms');
    expect(finalizeObservedHelperOperation).toHaveBeenCalledWith(
      'generated-operation-id',
      'failed',
      'Observed self-update helper completion timed out after 5025ms',
    );
  });

  test('observer mode requests retained exclusivity when its terminal save fails', async () => {
    const context = createContext();
    const dependencies = createDependencies({
      getConfiguration: () => ({ dryrun: false, helpercompletiontimeout: 25 }),
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      waitForObservedHelperCompletion: vi
        .fn()
        .mockRejectedValue(
          new Error('Observed self-update helper completion timed out after 5025ms'),
        ),
      resolveObserverNetworkMode: vi.fn().mockResolvedValue('container:drydock-current-id'),
      finalizeObservedHelperOperation: vi.fn().mockRejectedValue(new Error('save failed')),
    });

    await expect(
      executeSelfUpdateTransition(
        dependencies,
        context,
        createContainer({ name: 'socket-proxy' }),
        { info: vi.fn(), warn: vi.fn() },
      ),
    ).rejects.toThrow(
      'Observed self-update helper stopped but its failure was not durably saved: save failed',
    );
  });

  test('uses container name for temp rename prefix instead of hardcoded drydock', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({ Name: '/socket-proxy' }),
    });
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
    });
    const log = { info: vi.fn(), warn: vi.fn() };

    await executeSelfUpdateTransition(dependencies, context, createContainer(), log);

    expect(context.currentContainer.rename).toHaveBeenCalledWith({
      name: expect.stringMatching(/^socket-proxy-old-\d+$/),
    });
  });

  test('rolls back when new container inspect fails', async () => {
    const context = createContext();
    context.newContainer.inspect.mockRejectedValue(new Error('inspect failed'));
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
    });
    const log = { info: vi.fn(), warn: vi.fn() };

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), log),
    ).rejects.toThrow('inspect failed');

    expect(context.newContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(context.currentContainer.rename).toHaveBeenNthCalledWith(2, { name: 'drydock' });
    expect(log.warn).toHaveBeenCalledWith(
      'Failed to inspect new container, rolling back: inspect failed',
    );
  });

  test.each([
    ['rolls back a new container', 'newContainer'],
    ['carries on past a helper', 'helperContainer'],
  ])('%s that cannot be inspected in time', async (_name, handle) => {
    vi.useFakeTimers();
    try {
      const context = createContext();
      context[handle as 'newContainer'].inspect = vi.fn(() => new Promise<never>(() => {}));
      const dependencies = createDependencies({
        createContainer: vi.fn().mockResolvedValue(context.newContainer),
        helperExitCheckDelayMs: 0,
      });
      const log = { info: vi.fn(), warn: vi.fn() };

      const run = executeSelfUpdateTransition(dependencies, context, createContainer(), log).then(
        () => 'finished',
        (error: Error) => error.message,
      );
      await vi.advanceTimersByTimeAsync(30_000);

      await expect(run).resolves.toContain(
        handle === 'newContainer' ? 'did not answer within 30000ms' : 'finished',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test('touchOperation is called with the operation id before helper container is spawned', async () => {
    const context = createContext();
    const touchOperation = vi.fn();
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      touchOperation,
    });
    const log = { info: vi.fn(), warn: vi.fn() };

    await executeSelfUpdateTransition(
      dependencies,
      context,
      createContainer(),
      log,
      'op-touch-test',
    );
    expect(touchOperation).toHaveBeenCalledOnce();
    expect(touchOperation).toHaveBeenCalledWith('op-touch-test');

    // Must be called before the helper container create (which triggers the log line)
    const touchCallOrder = touchOperation.mock.invocationCallOrder[0];
    const helperCreateCallOrder = context.dockerApi.createContainer.mock.invocationCallOrder[0];
    expect(touchCallOrder).toBeLessThan(helperCreateCallOrder);
  });

  test('touchOperation absent does not crash (optional-chaining branch)', async () => {
    const context = createContext();
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      // touchOperation intentionally omitted
    });
    const log = { info: vi.fn(), warn: vi.fn() };

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), log, 'op-no-touch'),
    ).resolves.toBe(true);
  });

  test('rolls back when new container inspect fails and remove also fails', async () => {
    const context = createContext();
    context.newContainer.inspect.mockRejectedValue(new Error('inspect failed'));
    context.newContainer.remove.mockRejectedValue(new Error('remove also failed'));
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
    });
    const log = { info: vi.fn(), warn: vi.fn() };

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), log),
    ).rejects.toThrow('inspect failed');

    expect(context.currentContainer.rename).toHaveBeenNthCalledWith(2, { name: 'drydock' });
  });
});

describe('resolveHelperDockerConnection', () => {
  function makeDeps(socketPath?: string) {
    return {
      findDockerSocketBind: vi.fn().mockReturnValue(socketPath),
    };
  }

  test('returns tcp mode when modem.host is a non-empty string and no socket bind is present', () => {
    const deps = makeDeps();
    const result = resolveHelperDockerConnection(
      deps,
      { createContainer: vi.fn(), modem: { host: 'docker-host', port: 2376, protocol: 'https' } },
      undefined,
    );
    expect(result).toEqual({ mode: 'tcp', host: 'docker-host', port: 2376, protocol: 'https' });
    // findDockerSocketBind is called first (socket-first precedence); it returns undefined
    // here, so the code falls through to TCP.
    expect(deps.findDockerSocketBind).toHaveBeenCalledWith(undefined);
  });

  test('infrastructure-update guard: socket bind takes precedence over modem.host', () => {
    // When the target container has the Docker socket bind-mounted AND the watcher also
    // has a TCP modem.host (e.g. Drydock talks to sockguard over TCP), the helper must
    // use the direct socket path — not the TCP connection that runs through the proxy
    // being replaced. This is the infrastructure update mode invariant.
    const deps = makeDeps('/var/run/docker.sock');
    const spec = createCurrentContainerSpec();
    const result = resolveHelperDockerConnection(
      deps,
      { createContainer: vi.fn(), modem: { host: 'sockguard-host', port: 2375, protocol: 'http' } },
      spec,
    );
    expect(result).toEqual({ mode: 'socket', socketPath: '/var/run/docker.sock' });
    expect(deps.findDockerSocketBind).toHaveBeenCalledWith(spec);
  });

  test('defaults port to 2375 and protocol to http when not provided', () => {
    const deps = makeDeps();
    const result = resolveHelperDockerConnection(
      deps,
      { createContainer: vi.fn(), modem: { host: 'docker-host' } },
      undefined,
    );
    expect(result).toEqual({ mode: 'tcp', host: 'docker-host', port: 2375, protocol: 'http' });
  });

  test('defaults port to 2375 when port is 0', () => {
    const deps = makeDeps();
    const result = resolveHelperDockerConnection(
      deps,
      { createContainer: vi.fn(), modem: { host: 'docker-host', port: 0 } },
      undefined,
    );
    expect(result).toEqual({ mode: 'tcp', host: 'docker-host', port: 2375, protocol: 'http' });
  });

  test('returns socket mode when modem.host is absent and socket bind is found', () => {
    const deps = makeDeps('/var/run/docker.sock');
    const spec = createCurrentContainerSpec();
    const result = resolveHelperDockerConnection(deps, { createContainer: vi.fn() }, spec);
    expect(result).toEqual({ mode: 'socket', socketPath: '/var/run/docker.sock' });
    expect(deps.findDockerSocketBind).toHaveBeenCalledWith(spec);
  });

  test('returns socket mode when modem.host is an empty string', () => {
    const deps = makeDeps('/var/run/docker.sock');
    const result = resolveHelperDockerConnection(
      deps,
      { createContainer: vi.fn(), modem: { host: '' } },
      createCurrentContainerSpec(),
    );
    expect(result).toEqual({ mode: 'socket', socketPath: '/var/run/docker.sock' });
  });

  test('throws when no modem.host and no socket bind found', () => {
    const deps = makeDeps(undefined);
    expect(() =>
      resolveHelperDockerConnection(deps, { createContainer: vi.fn() }, undefined),
    ).toThrow(
      'Self-update requires the Docker socket to be bind-mounted (e.g. /var/run/docker.sock:/var/run/docker.sock), or the watcher must be configured with a TCP Docker host',
    );
  });

  test('throws when modem.host contains a scheme prefix', () => {
    const deps = makeDeps(undefined);
    expect(() =>
      resolveHelperDockerConnection(
        deps,
        { createContainer: vi.fn(), modem: { host: 'tcp://docker-host' } },
        undefined,
      ),
    ).toThrow('must be a bare hostname or IP, not a URL');
  });

  test('throws when modem.host contains @', () => {
    const deps = makeDeps(undefined);
    expect(() =>
      resolveHelperDockerConnection(
        deps,
        { createContainer: vi.fn(), modem: { host: 'user@docker-host' } },
        undefined,
      ),
    ).toThrow('must be a bare hostname or IP, not a userinfo string');
  });

  test('throws when modem.host contains a path separator', () => {
    const deps = makeDeps(undefined);
    expect(() =>
      resolveHelperDockerConnection(
        deps,
        { createContainer: vi.fn(), modem: { host: '/var/run/docker.sock' } },
        undefined,
      ),
    ).toThrow('must be a bare hostname or IP without path separators');
  });
});

describe('validateTcpDockerHost', () => {
  test('accepts a plain hostname', () => {
    expect(() => validateTcpDockerHost('docker-proxy')).not.toThrow();
  });

  test('accepts an IPv4 address', () => {
    expect(() => validateTcpDockerHost('192.168.1.100')).not.toThrow();
  });

  test('accepts a hostname with dots and hyphens', () => {
    expect(() => validateTcpDockerHost('my-docker.internal.example.com')).not.toThrow();
  });

  test('throws for empty string', () => {
    expect(() => validateTcpDockerHost('')).toThrow('must not be empty');
  });

  test('throws for http:// scheme prefix', () => {
    expect(() => validateTcpDockerHost('http://docker-host')).toThrow(
      'must be a bare hostname or IP, not a URL',
    );
  });

  test('throws for tcp:// scheme prefix', () => {
    expect(() => validateTcpDockerHost('tcp://docker-host')).toThrow(
      'must be a bare hostname or IP, not a URL',
    );
  });

  test('throws for https:// scheme prefix', () => {
    expect(() => validateTcpDockerHost('https://docker-host:2376')).toThrow(
      'must be a bare hostname or IP, not a URL',
    );
  });

  test('throws when host contains @', () => {
    expect(() => validateTcpDockerHost('user@docker-host')).toThrow(
      'must be a bare hostname or IP, not a userinfo string',
    );
  });

  test('throws when host contains a space', () => {
    expect(() => validateTcpDockerHost('docker host')).toThrow(
      'must be a bare hostname or IP without whitespace',
    );
  });

  test('throws when host contains a tab', () => {
    expect(() => validateTcpDockerHost('docker\thost')).toThrow(
      'must be a bare hostname or IP without whitespace',
    );
  });

  test('throws when host contains a forward slash', () => {
    expect(() => validateTcpDockerHost('/var/run/docker.sock')).toThrow(
      'must be a bare hostname or IP without path separators',
    );
  });

  test('throws when host contains a backslash', () => {
    expect(() => validateTcpDockerHost('docker\\host')).toThrow(
      'must be a bare hostname or IP without path separators',
    );
  });
});

describe('executeSelfUpdateTransition TCP mode', () => {
  function createTcpContext(networkMode?: string) {
    const currentContainer = {
      rename: vi.fn().mockResolvedValue(undefined),
    };
    const newContainer = {
      inspect: vi.fn().mockResolvedValue({ Id: 'new-container-id' }),
      remove: vi.fn().mockResolvedValue(undefined),
    };
    const helperContainer = {
      start: vi.fn().mockResolvedValue(undefined),
    };
    const dockerApi = {
      createContainer: vi.fn().mockResolvedValue(helperContainer),
      modem: { host: 'docker-proxy', port: 2375, protocol: 'http' },
    };
    const spec: Record<string, unknown> = {
      Name: '/drydock',
      Id: 'old-container-id',
    };
    if (networkMode !== undefined) {
      spec.HostConfig = { NetworkMode: networkMode };
    }
    return {
      dockerApi,
      auth: { username: 'bot', password: 'token' },
      newImage: 'ghcr.io/acme/drydock:2.0.0',
      currentContainer,
      currentContainerSpec: spec,
      newContainer,
      helperContainer,
    };
  }

  function createTcpDependencies() {
    return {
      getConfiguration: () => ({ dryrun: false }),
      findDockerSocketBind: vi.fn().mockReturnValue(undefined),
      insertContainerImageBackup: vi.fn(),
      pullImage: vi.fn().mockResolvedValue(undefined),
      getCloneRuntimeConfigOptions: vi.fn().mockResolvedValue({ runtime: true }),
      cloneContainer: vi.fn(() => ({ cloned: true })),
      createContainer: vi.fn(),
      createOperationId: vi.fn(() => 'tcp-op-id'),
      resolveFinalizeUrl: vi.fn(() => 'http://127.0.0.1:3000/api/v1/internal/self-update/finalize'),
      resolveFinalizeSecret: vi.fn(() => 'tcp-secret'),
    };
  }

  test('tcp mode: logs resolved TCP host at info level', async () => {
    const context = createTcpContext('host');
    const deps = createTcpDependencies();
    deps.createContainer = vi.fn().mockResolvedValue(context.newContainer);
    const log = { info: vi.fn(), warn: vi.fn() };

    await executeSelfUpdateTransition(deps, context as never, { name: 'drydock', image: {} }, log);

    expect(log.info).toHaveBeenCalledWith(
      'Self-update helper will connect to Docker via TCP: docker-proxy:2375',
    );
  });

  test('tcp mode: helper HostConfig has no Binds and includes TCP env vars', async () => {
    const context = createTcpContext('host');
    const deps = createTcpDependencies();
    deps.createContainer = vi.fn().mockResolvedValue(context.newContainer);
    const log = { info: vi.fn(), warn: vi.fn() };

    await executeSelfUpdateTransition(deps, context as never, { name: 'drydock', image: {} }, log);

    expect(context.dockerApi.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        Env: expect.arrayContaining([
          'DD_SELF_UPDATE_DOCKER_HOST=docker-proxy',
          'DD_SELF_UPDATE_DOCKER_PORT=2375',
          'DD_SELF_UPDATE_DOCKER_PROTOCOL=http',
        ]),
        HostConfig: {
          RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 3 },
          NetworkMode: 'host',
        },
      }),
    );
    const call = context.dockerApi.createContainer.mock.calls[0][0];
    expect(call.HostConfig.Binds).toBeUndefined();
  });

  test('tcp mode: helper HostConfig has no NetworkMode when spec has none', async () => {
    const context = createTcpContext(undefined);
    const deps = createTcpDependencies();
    deps.createContainer = vi.fn().mockResolvedValue(context.newContainer);
    const log = { info: vi.fn(), warn: vi.fn() };

    await executeSelfUpdateTransition(deps, context as never, { name: 'drydock', image: {} }, log);

    const call = context.dockerApi.createContainer.mock.calls[0][0];
    expect(call.HostConfig).toEqual({
      RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 3 },
    });
    expect(call.HostConfig.NetworkMode).toBeUndefined();
    expect(call.HostConfig.Binds).toBeUndefined();
  });

  test('tcp mode: helper HostConfig has no NetworkMode when NetworkMode is empty string', async () => {
    const context = createTcpContext('');
    const deps = createTcpDependencies();
    deps.createContainer = vi.fn().mockResolvedValue(context.newContainer);
    const log = { info: vi.fn(), warn: vi.fn() };

    await executeSelfUpdateTransition(deps, context as never, { name: 'drydock', image: {} }, log);

    const call = context.dockerApi.createContainer.mock.calls[0][0];
    expect(call.HostConfig).toEqual({
      RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 3 },
    });
    expect(call.HostConfig.NetworkMode).toBeUndefined();
  });
});

describe('SelfUpdateTransitionShared root break-glass env and helper watchdog', () => {
  function createRunningHelperContext(overrides = {}) {
    const context = createContext(overrides);
    context.helperContainer.inspect = vi.fn().mockResolvedValue({ State: { Running: true } });
    return context;
  }

  test('forwards the root break-glass pair to the helper when the parent has both set to true', async () => {
    const context = createRunningHelperContext({
      currentContainerSpec: createCurrentContainerSpec({
        Config: {
          Image: 'ghcr.io/acme/drydock:1.0.0',
          Env: [
            'DD_LOG_LEVEL=info',
            'DD_RUN_AS_ROOT=true',
            'DD_ALLOW_INSECURE_ROOT=true',
            'MALFORMED_ENTRY',
            '=leading-equals',
          ],
        },
      }),
    });
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      helperExitCheckDelayMs: 0,
    });
    const log = { info: vi.fn(), warn: vi.fn() };

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), log),
    ).resolves.toBe(true);

    const helperEnv = context.dockerApi.createContainer.mock.calls[0][0].Env;
    expect(helperEnv).toContain('DD_RUN_AS_ROOT=true');
    expect(helperEnv).toContain('DD_ALLOW_INSECURE_ROOT=true');
    expect(helperEnv).not.toContain('DD_LOG_LEVEL=info');
  });

  test('ignores non-string entries in the parent env list', async () => {
    const context = createRunningHelperContext({
      currentContainerSpec: createCurrentContainerSpec({
        Config: {
          Env: [42, 'DD_RUN_AS_ROOT=true', 'DD_ALLOW_INSECURE_ROOT=true'],
        },
      }),
    });
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      helperExitCheckDelayMs: 0,
    });

    await executeSelfUpdateTransition(dependencies, context, createContainer(), {
      info: vi.fn(),
      warn: vi.fn(),
    });

    const helperEnv = context.dockerApi.createContainer.mock.calls[0][0].Env;
    expect(helperEnv).toContain('DD_RUN_AS_ROOT=true');
    expect(helperEnv).toContain('DD_ALLOW_INSECURE_ROOT=true');
  });

  test.each([
    ['only DD_RUN_AS_ROOT', ['DD_RUN_AS_ROOT=true']],
    ['only DD_ALLOW_INSECURE_ROOT', ['DD_ALLOW_INSECURE_ROOT=true']],
    ['the acknowledgment set to false', ['DD_RUN_AS_ROOT=true', 'DD_ALLOW_INSECURE_ROOT=false']],
    ['neither', ['DD_LOG_LEVEL=info']],
  ])('does not forward the root break-glass pair with %s', async (_label, env) => {
    const context = createRunningHelperContext({
      currentContainerSpec: createCurrentContainerSpec({ Config: { Env: env } }),
    });
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      helperExitCheckDelayMs: 0,
    });

    await executeSelfUpdateTransition(dependencies, context, createContainer(), {
      info: vi.fn(),
      warn: vi.fn(),
    });

    const helperEnv = context.dockerApi.createContainer.mock.calls[0][0].Env;
    expect(helperEnv).not.toContain('DD_RUN_AS_ROOT=true');
    expect(helperEnv).not.toContain('DD_ALLOW_INSECURE_ROOT=true');
  });

  test('does not forward anything when the parent spec has no env list', async () => {
    const context = createRunningHelperContext();
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      helperExitCheckDelayMs: 0,
    });

    await executeSelfUpdateTransition(dependencies, context, createContainer(), {
      info: vi.fn(),
      warn: vi.fn(),
    });

    const helperEnv = context.dockerApi.createContainer.mock.calls[0][0].Env;
    expect(helperEnv).not.toContain('DD_RUN_AS_ROOT=true');
  });

  test('rolls the rename back when the helper has already exited non-zero', async () => {
    const context = createContext();
    context.helperContainer.inspect = vi
      .fn()
      .mockResolvedValue({ State: { Running: false, ExitCode: 1 } });
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      helperExitCheckDelayMs: 0,
    });
    const log = { info: vi.fn(), warn: vi.fn() };

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), log),
    ).rejects.toThrow(/exited with code 1/);

    expect(context.newContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(context.currentContainer.rename).toHaveBeenNthCalledWith(2, { name: 'drydock' });
    expect(log.info).not.toHaveBeenCalledWith(
      'Helper container started — process will terminate when old container stops',
    );
  });

  test('rolls the rename back when auto-remove already reaped the exited helper', async () => {
    const context = createContext();
    context.helperContainer.inspect = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('no such container'), { statusCode: 404 }));
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      helperExitCheckDelayMs: 0,
    });
    const log = { info: vi.fn(), warn: vi.fn() };

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), log),
    ).rejects.toThrow(/auto-removed/);

    expect(context.currentContainer.rename).toHaveBeenNthCalledWith(2, { name: 'drydock' });
  });

  test('reports an unknown exit code when the helper state carries none', async () => {
    const context = createContext();
    context.helperContainer.inspect = vi.fn().mockResolvedValue({});
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      helperExitCheckDelayMs: 0,
    });

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), {
        info: vi.fn(),
        warn: vi.fn(),
      }),
    ).rejects.toThrow(/exited with code unknown/);
  });

  test('tolerates a best-effort candidate removal failure while rolling back an exited helper', async () => {
    const context = createContext();
    context.newContainer.remove = vi.fn().mockRejectedValue(new Error('remove failed'));
    context.helperContainer.inspect = vi
      .fn()
      .mockResolvedValue({ State: { Running: false, ExitCode: 1 } });
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      helperExitCheckDelayMs: 0,
    });

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), {
        info: vi.fn(),
        warn: vi.fn(),
      }),
    ).rejects.toThrow(/exited with code 1/);

    expect(context.currentContainer.rename).toHaveBeenNthCalledWith(2, { name: 'drydock' });
  });

  test('does not roll back when the helper is still running', async () => {
    const context = createRunningHelperContext();
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      helperExitCheckDelayMs: 0,
    });
    const log = { info: vi.fn(), warn: vi.fn() };

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), log),
    ).resolves.toBe(true);

    expect(context.currentContainer.rename).toHaveBeenCalledTimes(1);
    expect(context.newContainer.remove).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      'Helper container started — process will terminate when old container stops',
    );
  });

  test('does not roll back when the inspect fails for a reason other than the helper being gone', async () => {
    const context = createContext();
    context.helperContainer.inspect = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('server error'), { statusCode: 500 }));
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      helperExitCheckDelayMs: 0,
    });

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), {
        info: vi.fn(),
        warn: vi.fn(),
      }),
    ).resolves.toBe(true);

    expect(context.currentContainer.rename).toHaveBeenCalledTimes(1);
  });

  test('does not roll back when the inspect rejects with a non-object', async () => {
    const context = createContext();
    context.helperContainer.inspect = vi.fn().mockRejectedValue('socket hang up');
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      helperExitCheckDelayMs: 0,
    });

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), {
        info: vi.fn(),
        warn: vi.fn(),
      }),
    ).resolves.toBe(true);

    expect(context.currentContainer.rename).toHaveBeenCalledTimes(1);
  });

  test('skips the watchdog entirely when the helper handle cannot be inspected', async () => {
    const context = createContext();
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
    });

    await expect(
      executeSelfUpdateTransition(dependencies, context, createContainer(), {
        info: vi.fn(),
        warn: vi.fn(),
      }),
    ).resolves.toBe(true);

    expect(context.currentContainer.rename).toHaveBeenCalledTimes(1);
  });
});

describe('SelfUpdateTransitionShared helper group_add inheritance', () => {
  async function runWithSpec(spec: ReturnType<typeof createCurrentContainerSpec>) {
    const context = createContext({ currentContainerSpec: spec });
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
    });
    await executeSelfUpdateTransition(dependencies, context, createContainer(), {
      info: vi.fn(),
      warn: vi.fn(),
    });
    return context.dockerApi.createContainer.mock.calls[0][0].HostConfig;
  }

  test('the helper gets the same supplementary groups as the running container', async () => {
    const hostConfig = await runWithSpec(
      createCurrentContainerSpec({
        HostConfig: {
          Binds: ['/var/run/docker.sock:/var/run/docker.sock'],
          GroupAdd: ['998', 'docker'],
        },
      }),
    );

    expect(hostConfig.GroupAdd).toEqual(['998', 'docker']);
    expect(hostConfig.Binds).toEqual(['/var/run/docker.sock:/var/run/docker.sock']);
  });

  test('unusable group_add entries are dropped and an empty list adds nothing', async () => {
    const mixed = await runWithSpec(
      createCurrentContainerSpec({
        HostConfig: {
          Binds: ['/var/run/docker.sock:/var/run/docker.sock'],
          GroupAdd: ['998', '', 42, null],
        },
      }),
    );
    const empty = await runWithSpec(
      createCurrentContainerSpec({
        HostConfig: { Binds: ['/var/run/docker.sock:/var/run/docker.sock'], GroupAdd: [] },
      }),
    );
    const notAList = await runWithSpec(
      createCurrentContainerSpec({
        HostConfig: { Binds: ['/var/run/docker.sock:/var/run/docker.sock'], GroupAdd: '998' },
      }),
    );

    expect(mixed.GroupAdd).toEqual(['998']);
    expect(empty).not.toHaveProperty('GroupAdd');
    expect(notAList).not.toHaveProperty('GroupAdd');
  });

  test('a container without group_add leaves the helper host config as it was', async () => {
    const hostConfig = await runWithSpec(createCurrentContainerSpec());

    expect(hostConfig).not.toHaveProperty('GroupAdd');
  });

  test('a TCP connection has no socket to reach, so no groups are passed', async () => {
    const context = createContext({
      dockerApi: {
        createContainer: vi.fn().mockResolvedValue({ start: vi.fn().mockResolvedValue(undefined) }),
        modem: { host: 'docker-proxy', port: 2375, protocol: 'http' },
      },
      currentContainerSpec: createCurrentContainerSpec({
        HostConfig: { Binds: [], GroupAdd: ['998'] },
      }),
    });
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
    });

    await executeSelfUpdateTransition(dependencies, context, createContainer(), {
      info: vi.fn(),
      warn: vi.fn(),
    });

    expect(context.dockerApi.createContainer.mock.calls[0][0].HostConfig).not.toHaveProperty(
      'GroupAdd',
    );
  });
});

describe('observed helper that dies at startup', () => {
  const exitedReason = 'helper container exited with code 1';

  function createObservedTransition({
    inspectOld,
    helperState = { Running: false, ExitCode: 1 },
    overrides = {},
  }: {
    inspectOld?: ReturnType<typeof vi.fn>;
    helperState?: { Running: boolean; ExitCode?: number };
    overrides?: Record<string, unknown>;
  } = {}) {
    const context = createContext();
    Object.assign(context.helperContainer, {
      inspect: vi.fn().mockResolvedValue({ State: helperState }),
      remove: vi.fn().mockResolvedValue(undefined),
    });
    if (inspectOld) {
      Object.assign(context.currentContainer, { inspect: inspectOld });
    }
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      helperExitCheckDelayMs: 0,
      helperApiTimeoutMs: 25,
      finalizeObservedHelperOperation: vi.fn(),
      waitForObservedHelperCompletion: vi.fn((operationId, timeoutMs) =>
        waitForSelfUpdateHelperCompletion(operationId, timeoutMs),
      ),
      clearObservedHelperCompletion: vi.fn(clearSelfUpdateHelperCompletion),
      ...overrides,
    });
    const log = { info: vi.fn(), warn: vi.fn() };
    const run = (operationId: string) =>
      executeSelfUpdateTransition(dependencies, context, createContainer(), log, operationId);
    return { context, dependencies, log, run };
  }

  const running = () => vi.fn().mockResolvedValue({ State: { Running: true } });

  test('puts the old container name back while the old container is still running', async () => {
    const { context, dependencies, log, run } = createObservedTransition({
      inspectOld: running(),
    });

    await expect(run('dead-op')).rejects.toThrow(`Self-update ${exitedReason}`);

    expect(log.warn).toHaveBeenCalledWith(`Self-update ${exitedReason}, rolling back`);
    expect(context.newContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(context.helperContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(context.currentContainer.rename).toHaveBeenLastCalledWith({ name: 'drydock' });
    expect(dependencies.clearObservedHelperCompletion).toHaveBeenCalledWith('dead-op');
    expect(dependencies.finalizeObservedHelperOperation).not.toHaveBeenCalled();
  });

  test('still renames the old container back when both removals fail', async () => {
    const { context, run } = createObservedTransition({ inspectOld: running() });
    context.newContainer.remove.mockRejectedValue(new Error('remove failed'));
    context.helperContainer.remove.mockRejectedValue(new Error('already gone'));

    await expect(run('dead-remove-op')).rejects.toThrow(`Self-update ${exitedReason}`);

    expect(context.currentContainer.rename).toHaveBeenLastCalledWith({ name: 'drydock' });
  });

  test('clears the completion wait when the rename back fails', async () => {
    const { context, dependencies, run } = createObservedTransition({ inspectOld: running() });
    context.currentContainer.rename
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('rename failed'));

    await expect(run('dead-rename-op')).rejects.toThrow('rename failed');

    expect(dependencies.clearObservedHelperCompletion).toHaveBeenCalledWith('dead-rename-op');
  });

  test.each<[string, ReturnType<typeof vi.fn> | undefined]>([
    ['is stopped', vi.fn().mockResolvedValue({ State: { Running: false } })],
    ['has no state', vi.fn().mockResolvedValue({})],
    ['fails to inspect', vi.fn().mockRejectedValue(new Error('proxy stopped'))],
    ['never answers', vi.fn(() => new Promise(() => {}))],
    ['cannot be inspected', undefined],
  ])('keeps waiting when the old container %s', async (description, inspectOld) => {
    const operationId = `waiting-op ${description}`;
    const { context, log, run } = createObservedTransition({ inspectOld });

    const transition = run(operationId);
    await new Promise((resolve) => setTimeout(resolve, 50));
    notifySelfUpdateHelperCompletion(operationId, { status: 'succeeded' });

    await expect(transition).resolves.toBe(true);
    expect(log.info).toHaveBeenCalledWith('Helper container completed successfully');
    expect(context.newContainer.remove).not.toHaveBeenCalled();
    expect(context.currentContainer.rename).toHaveBeenCalledOnce();
  });

  test('takes a completion that arrives while the old container is being checked', async () => {
    let answerInspect: (inspect: unknown) => void = () => {};
    const inspectOld = vi.fn(
      () =>
        new Promise((resolve) => {
          answerInspect = resolve;
        }),
    );
    const { context, run } = createObservedTransition({
      inspectOld,
      overrides: { helperApiTimeoutMs: 1_000 },
    });

    const transition = run('late-check-op');
    await vi.waitFor(() => expect(inspectOld).toHaveBeenCalledOnce());
    notifySelfUpdateHelperCompletion('late-check-op', { status: 'succeeded' });
    await expect(transition).resolves.toBe(true);
    answerInspect({ State: { Running: true } });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(context.newContainer.remove).not.toHaveBeenCalled();
    expect(context.currentContainer.rename).toHaveBeenCalledOnce();
  });

  test('leaves the old container alone while the helper is still running', async () => {
    const inspectOld = running();
    const { context, run } = createObservedTransition({
      inspectOld,
      helperState: { Running: true },
    });

    const transition = run('alive-op');
    await new Promise((resolve) => setTimeout(resolve, 20));
    notifySelfUpdateHelperCompletion('alive-op', { status: 'succeeded' });

    await expect(transition).resolves.toBe(true);
    expect(inspectOld).not.toHaveBeenCalled();
    expect(context.currentContainer.rename).toHaveBeenCalledOnce();
  });
});

describe('observed helper socket access', () => {
  const breakGlass = ['DD_RUN_AS_ROOT=true', 'DD_ALLOW_INSECURE_ROOT=true'];

  async function createHelper(
    target: Record<string, unknown>,
    controllerSpec?: Record<string, unknown>,
  ) {
    const context = createContext({ currentContainerSpec: createCurrentContainerSpec(target) });
    const dependencies = createDependencies({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      observeHelperCompletion: true,
      finalizeObservedHelperOperation: vi.fn(),
      waitForObservedHelperCompletion: vi.fn().mockResolvedValue({ status: 'succeeded' }),
      resolveObservedHelperRuntime: vi.fn().mockResolvedValue({
        dockerApi: context.dockerApi,
        networkMode: 'container:drydock-current-id',
        ...(controllerSpec ? { controllerSpec } : {}),
      }),
    });
    await executeSelfUpdateTransition(dependencies, context, createContainer(), {
      info: vi.fn(),
      warn: vi.fn(),
    });
    return context.dockerApi.createContainer.mock.calls[0][0];
  }

  const socketBinds = ['/var/run/docker.sock:/var/run/docker.sock'];

  test('joins the groups of the controller and the target without duplicates', async () => {
    const spec = await createHelper(
      { HostConfig: { Binds: socketBinds, GroupAdd: ['998', '999'] } },
      { HostConfig: { GroupAdd: ['999', '1000'] } },
    );

    expect(spec.HostConfig.GroupAdd).toEqual(['998', '999', '1000']);
  });

  test('takes groups from the controller when the target has none', async () => {
    const spec = await createHelper({}, { HostConfig: { GroupAdd: ['999'] } });

    expect(spec.HostConfig.GroupAdd).toEqual(['999']);
  });

  test.each([
    ['controller', {}, { Config: { Env: [...breakGlass, 'OTHER=1'] } }],
    ['target', { Config: { Env: [...breakGlass, 'OTHER=1'] } }, { Config: { Env: ['OTHER=2'] } }],
  ])('takes the root break-glass pair from the %s', async (_source, target, controller) => {
    const spec = await createHelper(target, controller);

    expect(spec.Env.filter((entry: string) => breakGlass.includes(entry))).toEqual(breakGlass);
    expect(spec.Env.filter((entry: string) => entry.startsWith('OTHER='))).toEqual([]);
  });

  test('does not assemble the break-glass pair from half of each spec', async () => {
    const spec = await createHelper(
      { Config: { Env: [breakGlass[0]] } },
      { Config: { Env: [breakGlass[1]] } },
    );

    expect(spec.Env.filter((entry: string) => breakGlass.includes(entry))).toEqual([]);
    expect(spec.HostConfig.GroupAdd).toBeUndefined();
  });
});
