import crypto from 'node:crypto';
import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  executeSelfUpdateTransition,
  findDockerSocketBind,
  RetainSelfUpdateLifecycleError,
  resolveHelperDockerConnection,
} from './SelfUpdateTransitionShared.js';
import {
  SELF_UPDATE_HEALTH_TIMEOUT_MS,
  SELF_UPDATE_POLL_INTERVAL_MS,
  SELF_UPDATE_START_TIMEOUT_MS,
} from './self-update-timeouts.js';

const SOCKET = '/var/run/docker.sock';
const HELPER_CMD = ['node', 'dist/triggers/providers/docker/self-update-controller-entrypoint.js'];

type Spec = {
  Image: string;
  Cmd: string[];
  Env: string[];
  Labels: Record<string, string>;
  HostConfig: Record<string, unknown>;
  name: string;
};

function createLog() {
  return { info: vi.fn(), warn: vi.fn() };
}

function createContainer(name = 'drydock') {
  return { name, image: { tag: { value: '1.0.0' } } };
}

function createContext(
  overrides: {
    dockerApi?: Record<string, unknown>;
    helper?: Record<string, unknown>;
    spec?: Record<string, unknown>;
  } = {},
) {
  const currentContainer = { rename: vi.fn().mockResolvedValue(undefined) };
  const newContainer = {
    inspect: vi.fn().mockResolvedValue({ Id: 'new-container-id' }),
    remove: vi.fn().mockResolvedValue(undefined),
  };
  const helperContainer = { start: vi.fn().mockResolvedValue(undefined), ...overrides.helper };
  const dockerApi = {
    createContainer: vi.fn().mockResolvedValue(helperContainer),
    ...overrides.dockerApi,
  };
  return {
    dockerApi,
    auth: { username: 'bot' },
    newImage: 'ghcr.io/acme/drydock:2.0.0',
    currentContainer,
    currentContainerSpec: {
      Name: '/drydock',
      Id: 'old-container-id',
      HostConfig: { Binds: [`${SOCKET}:${SOCKET}`] },
      ...overrides.spec,
    },
    newContainer,
    helperContainer,
  };
}

function createDependencies(
  context: ReturnType<typeof createContext>,
  overrides: Record<string, unknown> = {},
) {
  return {
    getConfiguration: () => ({ dryrun: false }),
    findDockerSocketBind,
    insertContainerImageBackup: vi.fn(),
    pullImage: vi.fn().mockResolvedValue(undefined),
    getCloneRuntimeConfigOptions: vi.fn().mockResolvedValue({}),
    cloneContainer: vi.fn(() => ({})),
    createContainer: vi.fn().mockResolvedValue(context.newContainer),
    createOperationId: vi.fn(() => 'generated-op'),
    resolveFinalizeUrl: vi.fn(() => 'http://127.0.0.1:3000/finalize'),
    resolveFinalizeSecret: vi.fn(() => 'finalize-secret'),
    clearObservedHelperCompletion: vi.fn(),
    helperExitCheckDelayMs: 0,
    ...overrides,
  };
}

function observerDependencies(
  context: ReturnType<typeof createContext>,
  overrides: Record<string, unknown> = {},
) {
  return createDependencies(context, {
    observeHelperCompletion: true,
    finalizeObservedHelperOperation: vi.fn(),
    waitForObservedHelperCompletion: vi.fn().mockResolvedValue({ status: 'succeeded' }),
    resolveObservedHelperRuntime: vi.fn(async () => ({
      dockerApi: context.dockerApi,
      networkMode: 'container:drydock-current-id',
    })),
    ...overrides,
  });
}

function run(
  dependencies: ReturnType<typeof createDependencies>,
  context: ReturnType<typeof createContext>,
  log = createLog(),
  operationId = 'op-1',
  container = createContainer(),
) {
  return executeSelfUpdateTransition(
    dependencies as never,
    context as never,
    container as never,
    log as never,
    operationId,
  );
}

function expectedBaseEnv(operationId: string) {
  return [
    `DD_SELF_UPDATE_OP_ID=${operationId}`,
    'DD_SELF_UPDATE_OLD_CONTAINER_ID=old-container-id',
    'DD_SELF_UPDATE_NEW_CONTAINER_ID=new-container-id',
    'DD_SELF_UPDATE_OLD_CONTAINER_NAME=drydock',
    'DD_SELF_UPDATE_FINALIZE_URL=http://127.0.0.1:3000/finalize',
    'DD_SELF_UPDATE_FINALIZE_SECRET=finalize-secret',
    `DD_SELF_UPDATE_START_TIMEOUT_MS=${SELF_UPDATE_START_TIMEOUT_MS}`,
    `DD_SELF_UPDATE_HEALTH_TIMEOUT_MS=${SELF_UPDATE_HEALTH_TIMEOUT_MS}`,
    `DD_SELF_UPDATE_POLL_INTERVAL_MS=${SELF_UPDATE_POLL_INTERVAL_MS}`,
    'DD_SELF_UPDATE_POST_START_LIVENESS_GRACE_MS=2000',
  ];
}

function runningInspect() {
  return vi.fn().mockResolvedValue({ State: { Running: true } });
}

function matchingInspect(spec: Spec, overrides: Record<string, unknown> = {}) {
  return {
    State: { Running: true },
    Config: {
      Image: spec.Image,
      Cmd: spec.Cmd,
      Env: spec.Env,
      Labels: spec.Labels,
      ...overrides,
    },
  };
}

function createLostCreateContext(
  buildInspect: (spec: Spec) => unknown,
  helperOverrides: Record<string, unknown> = {},
) {
  let captured: Spec | undefined;
  const recovered = {
    inspect: vi.fn(async () => buildInspect(captured!)),
    start: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    ...helperOverrides,
  };
  const context = createContext({
    dockerApi: {
      createContainer: vi.fn(async (spec: Spec) => {
        captured = spec;
        throw new Error('create response lost');
      }),
      getContainer: vi.fn(() => recovered),
    },
  });
  return { context, recovered };
}

const IDENTITY_MISMATCH =
  'Self-update helper create response was uncertain and reconciliation failed: recovered helper identity does not match the requested transition';

afterEach(() => {
  vi.useRealTimers();
});

describe('SelfUpdateTransitionShared mutation pins', () => {
  describe('exit watchdog timing', () => {
    async function settledAfter(
      dependencies: ReturnType<typeof createDependencies>,
      context: ReturnType<typeof createContext>,
      steps: number[],
    ) {
      const transition = run(dependencies, context);
      let settled = false;
      void transition.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      const observations: boolean[] = [];
      for (const step of steps) {
        await vi.advanceTimersByTimeAsync(step);
        observations.push(settled);
      }
      return observations;
    }

    test('waits three poll intervals by default before checking the helper', async () => {
      vi.useFakeTimers();
      const context = createContext({ helper: { inspect: runningInspect() } });
      const dependencies = createDependencies(context, { helperExitCheckDelayMs: undefined });

      const observations = await settledAfter(dependencies, context, [
        SELF_UPDATE_POLL_INTERVAL_MS * 3 - 1,
        1,
      ]);

      expect(observations).toEqual([false, true]);
    });

    test('honours an explicit watchdog delay over the default', async () => {
      vi.useFakeTimers();
      const context = createContext({ helper: { inspect: runningInspect() } });
      const dependencies = createDependencies(context, { helperExitCheckDelayMs: 7 });

      const observations = await settledAfter(dependencies, context, [6, 1]);

      expect(observations).toEqual([false, true]);
    });

    test('does not wait at all when the helper handle cannot be inspected', async () => {
      vi.useFakeTimers();
      const context = createContext();
      const dependencies = createDependencies(context, { helperExitCheckDelayMs: 5_000 });

      const observations = await settledAfter(dependencies, context, [0]);

      expect(observations).toEqual([true]);
    });

    test.each([[null], [undefined], ['socket hang up']])(
      'keeps going when the watchdog inspect rejects with %j',
      async (rejection) => {
        const context = createContext({
          helper: { inspect: vi.fn().mockRejectedValue(rejection) },
        });

        await expect(run(createDependencies(context), context)).resolves.toBe(true);

        expect(context.currentContainer.rename).toHaveBeenCalledTimes(1);
      },
    );

    test('warns with the early-exit reason before rolling back', async () => {
      const context = createContext({
        helper: {
          inspect: vi.fn().mockResolvedValue({ State: { Running: false, ExitCode: 1 } }),
        },
      });
      const log = createLog();

      await expect(run(createDependencies(context), context, log)).rejects.toThrow(
        'Self-update helper container exited with code 1',
      );

      expect(log.warn).toHaveBeenCalledWith(
        'Self-update helper container exited with code 1, rolling back',
      );
    });
  });

  describe('helper environment', () => {
    function capturedEnv(context: ReturnType<typeof createContext>): string[] {
      return (context.dockerApi.createContainer as ReturnType<typeof vi.fn>).mock.calls[0][0].Env;
    }

    // The restart-supervised helper learns its own name so it can inspect itself and, once
    // settled, remove itself (Docker refuses AutoRemove with a restart policy).
    function helperNameEnv(context: ReturnType<typeof createContext>): string {
      const { name } = (context.dockerApi.createContainer as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as Spec;
      return `DD_SELF_UPDATE_HELPER_NAME=${name}`;
    }

    test('passes exactly the base environment when the parent has no env list', async () => {
      const context = createContext({ helper: { inspect: runningInspect() } });

      await run(createDependencies(context), context);

      expect(capturedEnv(context)).toEqual([...expectedBaseEnv('op-1'), helperNameEnv(context)]);
    });

    test('observer mode helper carries no helper name, it is removed by AutoRemove', async () => {
      const context = createContext();

      await run(observerDependencies(context), context);

      expect(
        capturedEnv(context).some((entry) => entry.startsWith('DD_SELF_UPDATE_HELPER_NAME=')),
      ).toBe(false);
    });

    test('observer mode helper gets only self-update settings', async () => {
      const context = createContext();

      await run(observerDependencies(context), context);

      expect(
        capturedEnv(context).filter((entry) => !/^DD_SELF_UPDATE_[A-Z_]+=/u.test(entry)),
      ).toEqual([]);
    });

    test.each([
      ['only the root flag', ['DD_RUN_AS_ROOT=true']],
      ['only the ack flag', ['DD_ALLOW_INSECURE_ROOT=true']],
      ['one flag false', ['DD_RUN_AS_ROOT=true', 'DD_ALLOW_INSECURE_ROOT=false']],
    ])('does not forward the root pair with %s', async (_label, env) => {
      const context = createContext({
        helper: { inspect: runningInspect() },
        spec: { Config: { Env: env } },
      });

      await run(createDependencies(context), context);

      expect(capturedEnv(context)).toEqual([...expectedBaseEnv('op-1'), helperNameEnv(context)]);
    });

    test('forwards the root pair after the base environment', async () => {
      const context = createContext({
        helper: { inspect: runningInspect() },
        spec: { Config: { Env: ['DD_RUN_AS_ROOT=true', 'DD_ALLOW_INSECURE_ROOT=true'] } },
      });

      await run(createDependencies(context), context);

      expect(capturedEnv(context)).toEqual([
        ...expectedBaseEnv('op-1'),
        'DD_RUN_AS_ROOT=true',
        'DD_ALLOW_INSECURE_ROOT=true',
        helperNameEnv(context),
      ]);
    });

    test('derives the helper name from the operation id and nonce', async () => {
      const context = createContext({ helper: { inspect: runningInspect() } });

      await run(createDependencies(context), context);

      const spec = (context.dockerApi.createContainer as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as Spec;
      const nonce = spec.Labels['dd.self-update.helper-nonce'];
      const digest = crypto
        .createHash('sha256')
        .update('op-1')
        .update('\0')
        .update(nonce)
        .digest('hex')
        .slice(0, 32);
      expect(spec.name).toBe(`drydock-self-update-${digest}`);
      expect(spec.Cmd).toEqual(HELPER_CMD);
      expect(spec.Image).toBe('ghcr.io/acme/drydock:2.0.0');
    });
  });

  describe('transition setup', () => {
    test('proceeds when no configuration is available', async () => {
      const context = createContext();
      const dependencies = createDependencies(context, { getConfiguration: () => undefined });

      await expect(run(dependencies, context)).resolves.toBe(true);
    });

    test('falls back to the default completion timeout without configuration', async () => {
      const context = createContext();
      const waitForObservedHelperCompletion = vi.fn().mockResolvedValue({ status: 'succeeded' });
      const dependencies = observerDependencies(context, {
        getConfiguration: () => undefined,
        waitForObservedHelperCompletion,
      });

      await expect(run(dependencies, context)).resolves.toBe(true);

      expect(waitForObservedHelperCompletion).toHaveBeenCalledWith('op-1', 605_000);
      const spec = (context.dockerApi.createContainer as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as Spec;
      expect(spec.Env).toContain('DD_SELF_UPDATE_HELPER_COMPLETION_TIMEOUT_MS=600000');
    });

    test('binds the Docker socket alongside the observed network mode', async () => {
      const context = createContext();

      await run(observerDependencies(context), context);

      const spec = (context.dockerApi.createContainer as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as Spec;
      expect(spec.HostConfig).toEqual({
        AutoRemove: true,
        Binds: [`${SOCKET}:${SOCKET}`],
        NetworkMode: 'container:drydock-current-id',
      });
    });

    test('only strips a leading slash from the container name', async () => {
      const context = createContext({
        helper: { inspect: runningInspect() },
        spec: { Name: 'drydock/extra' },
      });
      const log = createLog();

      await run(createDependencies(context), context, log);

      expect(context.currentContainer.rename).toHaveBeenCalledWith({
        name: expect.stringMatching(/^drydock\/extra-old-\d+$/),
      });
      expect(log.info).toHaveBeenCalledWith(
        expect.stringMatching(/^Rename container drydock\/extra to drydock\/extra-old-\d+$/),
      );
    });

    test('announces the helper spawn', async () => {
      const context = createContext({ helper: { inspect: runningInspect() } });
      const log = createLog();

      await run(createDependencies(context), context, log);

      expect(log.info).toHaveBeenCalledWith('Spawning helper container for self-update transition');
    });

    test('findDockerSocketBind tolerates a spec without host config', () => {
      expect(findDockerSocketBind({})).toBeUndefined();
      expect(findDockerSocketBind({ HostConfig: {} })).toBeUndefined();
    });

    test('an empty modem host is treated as no TCP host', () => {
      expect(() =>
        resolveHelperDockerConnection(
          { findDockerSocketBind: () => undefined },
          { modem: { host: '' } } as never,
          {} as never,
        ),
      ).toThrow(/Self-update requires the Docker socket to be bind-mounted/);
    });
  });

  describe('bounded helper requests', () => {
    test('reports a create request timeout by name', async () => {
      vi.useFakeTimers();
      const context = createContext({
        dockerApi: { createContainer: vi.fn(() => new Promise(() => {})) },
      });
      const dependencies = createDependencies(context, { helperApiTimeoutMs: 25 });

      const outcome = expect(run(dependencies, context)).rejects.toThrow(
        'Self-update helper create request timed out after 25ms',
      );
      await vi.advanceTimersByTimeAsync(25);

      await outcome;
      expect(context.currentContainer.rename).toHaveBeenLastCalledWith({ name: 'drydock' });
    });

    test('reports a start request timeout by name', async () => {
      vi.useFakeTimers();
      const context = createContext({ helper: { start: vi.fn(() => new Promise(() => {})) } });
      const dependencies = createDependencies(context, { helperApiTimeoutMs: 25 });

      const outcome = expect(run(dependencies, context)).rejects.toThrow(
        'Self-update helper start request timed out after 25ms',
      );
      await vi.advanceTimersByTimeAsync(25);

      await outcome;
    });

    test('reports a recovery inspect timeout by name', async () => {
      vi.useFakeTimers();
      const context = createContext({
        dockerApi: {
          createContainer: vi.fn().mockRejectedValue(new Error('create response lost')),
          getContainer: vi.fn(() => ({ inspect: vi.fn(() => new Promise(() => {})) })),
        },
      });
      const dependencies = createDependencies(context, { helperApiTimeoutMs: 25 });

      const outcome = run(dependencies, context).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(25);

      const error = (await outcome) as Error;
      expect(error).toBeInstanceOf(RetainSelfUpdateLifecycleError);
      expect(error.message).toBe(
        'Self-update helper create response was uncertain and reconciliation failed: Self-update helper inspect request timed out after 25ms',
      );
    });

    test('leaves no live deadline behind once a request settles', async () => {
      vi.useFakeTimers();
      const context = createContext({ helper: { inspect: runningInspect() } });
      const dependencies = createDependencies(context, { helperApiTimeoutMs: 25 });

      const transition = run(dependencies, context);
      await vi.advanceTimersByTimeAsync(1);
      await expect(transition).resolves.toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);

      const createSpec = (context.dockerApi.createContainer as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as { abortSignal: AbortSignal };
      const startArg = (context.helperContainer.start as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as { abortSignal: AbortSignal };
      expect(createSpec.abortSignal.aborted).toBe(false);
      expect(startArg.abortSignal.aborted).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('recovered helper identity', () => {
    test.each<[string, (spec: Spec) => unknown]>([
      ['no Config at all', () => ({ State: { Running: true } })],
      ['a different image', (spec) => matchingInspect(spec, { Image: 'other:1' })],
      ['no Cmd', (spec) => matchingInspect(spec, { Cmd: undefined })],
      ['a string Cmd', (spec) => matchingInspect(spec, { Cmd: spec.Cmd.join(' ') })],
      ['a shorter Cmd prefix', (spec) => matchingInspect(spec, { Cmd: spec.Cmd.slice(0, 1) })],
      ['a longer Cmd', (spec) => matchingInspect(spec, { Cmd: [...spec.Cmd, 'extra'] })],
      [
        'a Cmd with the same length and a different first entry',
        (spec) => matchingInspect(spec, { Cmd: ['bash', spec.Cmd[1]] }),
      ],
      [
        'a Cmd with the same length and a different last entry',
        (spec) => matchingInspect(spec, { Cmd: [spec.Cmd[0], 'other.js'] }),
      ],
      ['no Env', (spec) => matchingInspect(spec, { Env: undefined })],
      ['a non-array Env', (spec) => matchingInspect(spec, { Env: 'A=1' })],
      ['no Labels', (spec) => matchingInspect(spec, { Labels: undefined })],
      ['null Labels', (spec) => matchingInspect(spec, { Labels: null })],
      [
        'Labels that are a function carrying the right keys',
        (spec) => matchingInspect(spec, { Labels: Object.assign(() => undefined, spec.Labels) }),
      ],
      [
        'a changed label value',
        (spec) =>
          matchingInspect(spec, { Labels: { ...spec.Labels, 'dd.self-update.operation-id': 'x' } }),
      ],
      ['a missing expected env entry', (spec) => matchingInspect(spec, { Env: spec.Env.slice(1) })],
      [
        'a changed env value',
        (spec) =>
          matchingInspect(spec, {
            Env: spec.Env.map((entry) =>
              entry.startsWith('DD_SELF_UPDATE_OP_ID=') ? 'DD_SELF_UPDATE_OP_ID=other' : entry,
            ),
          }),
      ],
      [
        'a duplicated env key with another value',
        (spec) => matchingInspect(spec, { Env: [...spec.Env, 'DD_SELF_UPDATE_OP_ID=other'] }),
      ],
    ])('rejects a recovered helper with %s', async (_label, buildInspect) => {
      const { context } = createLostCreateContext(buildInspect);

      const error = (await run(createDependencies(context), context).catch(
        (caught: unknown) => caught,
      )) as Error;

      expect(error).toBeInstanceOf(RetainSelfUpdateLifecycleError);
      expect(error.message).toBe(IDENTITY_MISMATCH);
    });

    test('accepts a recovered helper whose env also holds non-string entries', async () => {
      const log = createLog();
      const { context, recovered } = createLostCreateContext((spec) =>
        matchingInspect(spec, { Env: [42, null, ...spec.Env, { not: 'a string' }] }),
      );

      await expect(run(createDependencies(context), context, log)).resolves.toBe(true);

      expect(recovered.start).not.toHaveBeenCalled();
      expect(log.info).toHaveBeenCalledWith(
        'Self-update helper was already running after its create response was lost',
      );
    });

    test('treats a recovered helper with no state as not running', async () => {
      const { context, recovered } = createLostCreateContext((spec) => matchingInspect(spec));
      recovered.inspect
        .mockImplementationOnce(async () => {
          const spec = (context.dockerApi.createContainer as ReturnType<typeof vi.fn>).mock
            .calls[0][0] as Spec;
          const inspect = matchingInspect(spec) as { State?: unknown };
          delete inspect.State;
          return inspect;
        })
        .mockResolvedValue({ State: { Running: true } });

      await expect(run(createDependencies(context), context)).resolves.toBe(true);

      expect(recovered.start).toHaveBeenCalledTimes(1);
    });

    test('logs when a started helper is found running after its start response was lost', async () => {
      const log = createLog();
      let captured: Spec | undefined;
      const recovered = {
        inspect: vi.fn(async () => matchingInspect(captured!)),
        start: vi.fn(),
      };
      const context = createContext({
        helper: { start: vi.fn().mockRejectedValue(new Error('start response lost')) },
        dockerApi: { getContainer: vi.fn(() => recovered) },
      });
      (context.dockerApi.createContainer as ReturnType<typeof vi.fn>).mockImplementation(
        async (spec: Spec) => {
          captured = spec;
          return context.helperContainer;
        },
      );

      await expect(run(createDependencies(context), context, log)).resolves.toBe(true);

      expect(log.info).toHaveBeenCalledWith(
        'Self-update helper is running after its start response was lost',
      );
    });
  });

  describe('observed helper completion', () => {
    const missingError = Object.assign(new Error('helper already auto-removed'), {
      statusCode: 404,
    });

    test('logs a successful observed completion', async () => {
      const context = createContext();
      const log = createLog();

      await expect(run(observerDependencies(context), context, log)).resolves.toBe(true);

      expect(log.info).toHaveBeenCalledWith('Helper container completed successfully');
    });

    test('surfaces a rollback seen during a lost create response unwrapped', async () => {
      const context = createContext({
        dockerApi: {
          createContainer: vi.fn().mockRejectedValue(new Error('create response lost')),
          getContainer: vi.fn(() => ({ inspect: vi.fn().mockRejectedValue(missingError) })),
        },
      });
      const dependencies = observerDependencies(context, {
        waitForObservedHelperCompletion: vi
          .fn()
          .mockResolvedValue({ status: 'rolled-back', lastError: 'helper rolled back' }),
      });

      const error = (await run(dependencies, context, createLog(), 'rollback-op').catch(
        (caught: unknown) => caught,
      )) as Error;

      expect(error).not.toBeInstanceOf(RetainSelfUpdateLifecycleError);
      expect(error.message).toBe('helper rolled back');
      expect(dependencies.clearObservedHelperCompletion).toHaveBeenCalledWith('rollback-op');
      expect(dependencies.finalizeObservedHelperOperation).not.toHaveBeenCalled();
    });

    test('surfaces a rollback seen during a lost start response unwrapped', async () => {
      const context = createContext({
        helper: { start: vi.fn().mockRejectedValue(new Error('start response lost')) },
        dockerApi: {
          getContainer: vi.fn(() => ({ inspect: vi.fn().mockRejectedValue(missingError) })),
        },
      });
      const dependencies = observerDependencies(context, {
        waitForObservedHelperCompletion: vi
          .fn()
          .mockResolvedValue({ status: 'rolled-back', lastError: 'helper rolled back' }),
      });

      const error = (await run(dependencies, context, createLog(), 'rollback-op').catch(
        (caught: unknown) => caught,
      )) as Error;

      expect(error).not.toBeInstanceOf(RetainSelfUpdateLifecycleError);
      expect(error.message).toBe('helper rolled back');
      expect(dependencies.clearObservedHelperCompletion).toHaveBeenCalledWith('rollback-op');
    });

    test('does not durably fail the operation for an observed rollback', async () => {
      const context = createContext();
      const dependencies = observerDependencies(context, {
        waitForObservedHelperCompletion: vi
          .fn()
          .mockResolvedValue({ status: 'rolled-back', lastError: 'helper rolled back' }),
      });

      await expect(run(dependencies, context)).rejects.toThrow('helper rolled back');

      expect(dependencies.finalizeObservedHelperOperation).not.toHaveBeenCalled();
    });

    test('does not durably fail the operation for an unrelated wait error', async () => {
      const context = createContext();
      const dependencies = observerDependencies(context, {
        waitForObservedHelperCompletion: vi.fn().mockRejectedValue(new Error('wait exploded')),
      });

      await expect(run(dependencies, context)).rejects.toThrow('wait exploded');

      expect(dependencies.finalizeObservedHelperOperation).not.toHaveBeenCalled();
    });

    test('durably fails the operation only for the completion deadline', async () => {
      const context = createContext();
      const dependencies = observerDependencies(context, {
        waitForObservedHelperCompletion: vi
          .fn()
          .mockRejectedValue(new Error('Observed self-update helper completion timed out')),
      });

      await expect(run(dependencies, context)).rejects.toThrow(
        'Observed self-update helper completion timed out',
      );

      expect(dependencies.finalizeObservedHelperOperation).toHaveBeenCalledWith(
        'op-1',
        'failed',
        'Observed self-update helper completion timed out',
      );
    });

    test('releases the completion wait when the helper cannot be created', async () => {
      const context = createContext({
        dockerApi: { createContainer: vi.fn().mockRejectedValue(new Error('create failed')) },
      });
      const dependencies = observerDependencies(context, {
        waitForObservedHelperCompletion: vi.fn(() => new Promise(() => {})),
      });

      await expect(run(dependencies, context, createLog(), 'release-op')).rejects.toThrow(
        'create failed',
      );

      expect(dependencies.clearObservedHelperCompletion).toHaveBeenCalledTimes(1);
      expect(dependencies.clearObservedHelperCompletion).toHaveBeenCalledWith('release-op');
      expect(context.newContainer.remove).toHaveBeenCalledWith({ force: true });
    });

    test('has nothing to release when no completion wait was started', async () => {
      const context = createContext({
        dockerApi: { createContainer: vi.fn().mockRejectedValue(new Error('create failed')) },
      });
      const dependencies = createDependencies(context);

      await expect(run(dependencies, context)).rejects.toThrow('create failed');

      expect(dependencies.clearObservedHelperCompletion).not.toHaveBeenCalled();
    });
  });
});
