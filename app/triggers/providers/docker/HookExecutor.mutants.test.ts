import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import HookExecutor from './HookExecutor.js';

function createContainer(overrides: Record<string, unknown> = {}) {
  return {
    name: 'web',
    id: 'container-id',
    image: { name: 'ghcr.io/acme/web', tag: { value: '1.0.0' } },
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '1.0.1' },
    labels: {} as Record<string, string>,
    ...overrides,
  };
}

function createExecutor(overrides: Record<string, unknown> = {}) {
  const recordHookAudit = vi.fn();
  const executor = new HookExecutor({
    runHook: vi.fn(),
    getPreferredLabelValue: (labels, ddKey) => labels?.[ddKey],
    getLogger: () => ({ child: () => ({}), warn: vi.fn() }),
    recordHookAudit,
    ...overrides,
  } as never);
  return { executor, recordHookAudit };
}

describe('HookExecutor mutants', () => {
  beforeEach(() => {
    delete process.env.DD_HOOKS_ENABLED;
    delete process.env.DD_HOOKS_ALLOW_IMAGE_LABELS;
  });

  afterEach(() => {
    delete process.env.DD_HOOKS_ENABLED;
    delete process.env.DD_HOOKS_ALLOW_IMAGE_LABELS;
  });

  describe('buildHookConfig env values', () => {
    test('null and undefined update values become empty strings', () => {
      const { executor } = createExecutor();
      const config = executor.buildHookConfig(
        createContainer({
          updateKind: { kind: 'digest', localValue: null, remoteValue: undefined },
        }),
      );
      expect(config.hookEnv.DD_UPDATE_FROM).toBe('');
      expect(config.hookEnv.DD_UPDATE_TO).toBe('');
      expect(config.hookEnv.DD_UPDATE_KIND).toBe('digest');
    });

    test('undefined and null scalar fields become empty strings', () => {
      const { executor } = createExecutor();
      const config = executor.buildHookConfig(
        createContainer({
          name: undefined,
          id: null,
          updateKind: { kind: undefined, localValue: 'x', remoteValue: 'y' },
        }),
      );
      expect(config.hookEnv.DD_CONTAINER_NAME).toBe('');
      expect(config.hookEnv.DD_CONTAINER_ID).toBe('');
      expect(config.hookEnv.DD_UPDATE_KIND).toBe('');
    });

    test('a missing label logger does not break config building', () => {
      const { executor } = createExecutor({ getLogger: () => ({}) });
      expect(() => executor.buildHookConfig(createContainer())).not.toThrow();
    });

    test('control characters, DEL, and the space are replaced but 0x21 is kept', () => {
      const { executor } = createExecutor();
      const config = executor.buildHookConfig(
        createContainer({
          name: 'a\u0000b\u001fc d\u007fe!f g',
          id: ' x',
        }),
      );
      expect(config.hookEnv.DD_CONTAINER_NAME).toBe('a_b_c_d_e!f_g');
      expect(config.hookEnv.DD_CONTAINER_ID).toBe('_x');
    });

    test('leading dashes are stripped but inner dashes stay', () => {
      const { executor } = createExecutor();
      const config = executor.buildHookConfig(createContainer({ name: '--rm-all', id: '-x-y' }));
      expect(config.hookEnv.DD_CONTAINER_NAME).toBe('rm-all');
      expect(config.hookEnv.DD_CONTAINER_ID).toBe('x-y');
    });

    test('every shell-unsafe character is replaced', () => {
      const { executor } = createExecutor();
      const unsafe = '`$;&|<>() *?[]{}~\\"\'';
      const config = executor.buildHookConfig(createContainer({ name: `a${unsafe}b` }));
      expect(config.hookEnv.DD_CONTAINER_NAME).toBe(`a${'_'.repeat(unsafe.length)}b`);
    });
  });

  describe('timeout parsing', () => {
    function timeoutFor(value: string | undefined) {
      const { executor } = createExecutor();
      return executor.buildHookConfig(
        createContainer({ labels: value === undefined ? {} : { 'dd.hook.timeout': value } }),
      ).hookTimeout;
    }

    test('uses a positive integer, falls back for zero, garbage, and unset', () => {
      expect(timeoutFor('1500')).toBe(1500);
      expect(timeoutFor('1')).toBe(1);
      expect(timeoutFor('0')).toBe(60000);
      expect(timeoutFor('abc')).toBe(60000);
      expect(timeoutFor('-5')).toBe(60000);
      expect(timeoutFor('')).toBe(60000);
      expect(timeoutFor(undefined)).toBe(60000);
    });
  });

  describe('pre abort flag', () => {
    test('defaults to true, parses case-insensitively, and false otherwise', () => {
      const { executor } = createExecutor();
      const abortFor = (value?: string) =>
        executor.buildHookConfig(
          createContainer({ labels: value === undefined ? {} : { 'dd.hook.pre.abort': value } }),
        ).hookPreAbort;
      expect(abortFor()).toBe(true);
      expect(abortFor('TRUE')).toBe(true);
      expect(abortFor('false')).toBe(false);
      expect(abortFor('yes')).toBe(false);
    });
  });

  describe('remote workload hook config', () => {
    const labels = { 'dd.hook.pre': 'echo pre', 'dd.hook.post': 'echo post' };

    test('drops hook commands, warns and audits keys only when hooks are enabled', async () => {
      process.env.DD_HOOKS_ENABLED = 'true';
      const warn = vi.fn();
      const { executor, recordHookAudit } = createExecutor({
        getLogger: () => ({ child: () => ({}), warn }),
      });
      const container = createContainer({ labels });
      const config = await executor.resolveHookConfig(container, undefined, {
        remoteWorkload: true,
      });
      expect(config.hookPre).toBeUndefined();
      expect(config.hookPost).toBeUndefined();
      expect(config.hookEnv.DD_CONTAINER_NAME).toBe('web');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('(dd.hook.pre, dd.hook.post)');
      expect(warn.mock.calls[0][0]).toContain('container web');
      expect(warn.mock.calls[0][0]).not.toContain('echo');
      expect(recordHookAudit).toHaveBeenCalledTimes(1);
      const [action, auditContainer, status, details] = recordHookAudit.mock.calls[0];
      expect(action).toBe('hook-label-ignored');
      expect(auditContainer).toBe(container);
      expect(status).toBe('info');
      expect(details).toContain('(dd.hook.pre, dd.hook.post)');
      expect(details).toContain('web (container-id)');
      expect(details).not.toContain('echo');
    });

    test('lists only the keys that carry a value', async () => {
      process.env.DD_HOOKS_ENABLED = 'true';
      const { executor, recordHookAudit } = createExecutor();
      await executor.resolveHookConfig(
        createContainer({ labels: { 'dd.hook.pre': '', 'dd.hook.post': 'echo post' } }),
        undefined,
        { remoteWorkload: true },
      );
      expect(recordHookAudit.mock.calls[0][3]).toContain('(dd.hook.post)');
      expect(recordHookAudit.mock.calls[0][3]).not.toContain('dd.hook.pre');
    });

    test('stays silent when hooks are disabled', async () => {
      const warn = vi.fn();
      const { executor, recordHookAudit } = createExecutor({
        getLogger: () => ({ child: () => ({}), warn }),
      });
      await executor.resolveHookConfig(createContainer({ labels }), undefined, {
        remoteWorkload: true,
      });
      expect(warn).not.toHaveBeenCalled();
      expect(recordHookAudit).not.toHaveBeenCalled();
    });

    test('stays silent when no hook command labels are present', async () => {
      process.env.DD_HOOKS_ENABLED = 'true';
      const { executor, recordHookAudit } = createExecutor();
      await executor.resolveHookConfig(
        createContainer({ labels: { 'dd.hook.timeout': '5' } }),
        undefined,
        { remoteWorkload: true },
      );
      expect(recordHookAudit).not.toHaveBeenCalled();
    });

    test('a missing logger does not throw', async () => {
      process.env.DD_HOOKS_ENABLED = 'true';
      const { executor, recordHookAudit } = createExecutor({ getLogger: () => undefined });
      await expect(
        executor.resolveHookConfig(createContainer({ labels }), undefined, {
          remoteWorkload: true,
        }),
      ).resolves.toBeDefined();
      expect(recordHookAudit).toHaveBeenCalledTimes(1);
    });

    test('a logger without warn does not throw', async () => {
      process.env.DD_HOOKS_ENABLED = 'true';
      const { executor, recordHookAudit } = createExecutor({ getLogger: () => ({}) });
      await expect(
        executor.resolveHookConfig(createContainer({ labels }), undefined, {
          remoteWorkload: true,
        }),
      ).resolves.toBeDefined();
      expect(recordHookAudit).toHaveBeenCalledTimes(1);
    });
  });

  describe('image label provenance', () => {
    beforeEach(() => {
      process.env.DD_HOOKS_ENABLED = 'true';
    });

    const hookLabels = { 'dd.hook.pre': 'echo pre', 'app.name': 'web' };

    test('passes labels through untouched when hooks are disabled', async () => {
      delete process.env.DD_HOOKS_ENABLED;
      const inspectContainerSpec = vi.fn();
      const { executor } = createExecutor({ inspectContainerSpec });
      const config = await executor.resolveHookConfig(createContainer({ labels: hookLabels }));
      expect(config.hookPre).toBe('echo pre');
      expect(inspectContainerSpec).not.toHaveBeenCalled();
    });

    test('passes labels through when image labels are allowed', async () => {
      process.env.DD_HOOKS_ALLOW_IMAGE_LABELS = 'true';
      const inspectContainerSpec = vi.fn();
      const { executor } = createExecutor({ inspectContainerSpec });
      const config = await executor.resolveHookConfig(createContainer({ labels: hookLabels }));
      expect(config.hookPre).toBe('echo pre');
      expect(inspectContainerSpec).not.toHaveBeenCalled();
    });

    test('does not inspect the image when there are no hook labels', async () => {
      const inspectContainerSpec = vi.fn();
      const { executor } = createExecutor({ inspectContainerSpec });
      await executor.resolveHookConfig(createContainer({ labels: { 'app.name': 'web' } }));
      expect(inspectContainerSpec).not.toHaveBeenCalled();
    });

    test('uses the supplied container spec without inspecting', async () => {
      const inspectContainerSpec = vi.fn();
      const inspectImageConfig = vi.fn().mockResolvedValue({ Labels: {} });
      const { executor } = createExecutor({ inspectContainerSpec, inspectImageConfig });
      const dockerApi = { id: 'api' };
      await executor.resolveHookConfig(createContainer({ labels: hookLabels }), {
        dockerApi,
        currentContainerSpec: { Image: 'sha256:abc' },
      });
      expect(inspectContainerSpec).not.toHaveBeenCalled();
      expect(inspectImageConfig).toHaveBeenCalledTimes(1);
      expect(inspectImageConfig.mock.calls[0][0]).toBe(dockerApi);
      expect(inspectImageConfig.mock.calls[0][1]).toBe('sha256:abc');
    });

    test('falls back to inspecting the container spec when none is supplied', async () => {
      const dockerApi = { id: 'api' };
      const container = createContainer({ labels: hookLabels });
      const inspectContainerSpec = vi.fn().mockResolvedValue({ Image: 'sha256:def' });
      const inspectImageConfig = vi.fn().mockResolvedValue({ Labels: {} });
      const { executor } = createExecutor({ inspectContainerSpec, inspectImageConfig });
      await executor.resolveHookConfig(container, { dockerApi });
      expect(inspectContainerSpec).toHaveBeenCalledWith(dockerApi, container);
      expect(inspectImageConfig.mock.calls[0][1]).toBe('sha256:def');
    });

    async function expectUnverified(
      executor: HookExecutor,
      container = createContainer({ labels: hookLabels }),
    ) {
      const error = await executor.resolveHookConfig(container).catch((e: unknown) => e);
      expect(error).toMatchObject({
        name: 'TriggerPipelineError',
        code: 'hook-provenance-unverified',
        source: 'HookExecutor',
      });
      expect((error as Error).message).toContain('container web');
      expect((error as Error).message).toContain('[hook-provenance-unverified]');
    }

    test('refuses to run when the spec has an empty image id', async () => {
      const inspectImageConfig = vi.fn();
      const { executor } = createExecutor({
        inspectContainerSpec: vi.fn().mockResolvedValue({ Image: '' }),
        inspectImageConfig,
      });
      await expectUnverified(executor);
      expect(inspectImageConfig).not.toHaveBeenCalled();
    });

    test('refuses to run when the spec is unavailable', async () => {
      const { executor } = createExecutor({
        inspectContainerSpec: vi.fn().mockResolvedValue(undefined),
      });
      await expectUnverified(executor);
    });

    test('refuses to run when the image config is unavailable', async () => {
      const { executor } = createExecutor({
        inspectContainerSpec: vi.fn().mockResolvedValue({ Image: 'sha256:abc' }),
        inspectImageConfig: vi.fn().mockResolvedValue(undefined),
      });
      await expectUnverified(executor);
    });

    test('refuses to run when inspection throws', async () => {
      const { executor } = createExecutor({
        inspectContainerSpec: vi.fn().mockRejectedValue(new Error('boom')),
      });
      await expectUnverified(executor);
    });

    test('refuses to run when only the post command label is present', async () => {
      const { executor } = createExecutor({
        inspectContainerSpec: vi.fn().mockResolvedValue(undefined),
      });
      await expectUnverified(
        executor,
        createContainer({ labels: { 'dd.hook.post': 'echo post' } }),
      );
    });

    test('keeps labels when only modifier labels exist and provenance is unknown', async () => {
      const { executor } = createExecutor({
        inspectContainerSpec: vi.fn().mockResolvedValue(undefined),
      });
      const config = await executor.resolveHookConfig(
        createContainer({ labels: { 'dd.hook.timeout': '5', 'dd.hook.pre.abort': 'false' } }),
      );
      expect(config.hookTimeout).toBe(5);
      expect(config.hookPreAbort).toBe(false);
    });

    test('a command label mixed with modifier labels still refuses', async () => {
      const { executor } = createExecutor({
        inspectContainerSpec: vi.fn().mockResolvedValue(undefined),
      });
      await expectUnverified(
        executor,
        createContainer({ labels: { 'dd.hook.timeout': '5', 'dd.hook.pre': 'echo pre' } }),
      );
    });

    test('a null image Labels map means nothing came from the image', async () => {
      const { executor, recordHookAudit } = createExecutor({
        inspectContainerSpec: vi.fn().mockResolvedValue({ Image: 'sha256:abc' }),
        inspectImageConfig: vi.fn().mockResolvedValue({ Labels: null }),
      });
      const config = await executor.resolveHookConfig(createContainer({ labels: hookLabels }));
      expect(config.hookPre).toBe('echo pre');
      expect(recordHookAudit).not.toHaveBeenCalled();
    });

    test('drops image-baked hook labels, keeps operator ones, warns and audits keys only', async () => {
      const warn = vi.fn();
      const { executor, recordHookAudit } = createExecutor({
        getLogger: () => ({ child: () => ({}), warn }),
        inspectContainerSpec: vi.fn().mockResolvedValue({ Image: 'sha256:abc' }),
        inspectImageConfig: vi.fn().mockResolvedValue({
          Labels: { 'dd.hook.pre': 'echo baked', 'dd.hook.post': 'echo other', 'app.name': 'web' },
        }),
      });
      const container = createContainer({
        labels: {
          'dd.hook.pre': 'echo baked',
          'dd.hook.post': 'echo operator',
          'app.name': 'web',
        },
      });
      const config = await executor.resolveHookConfig(container);
      expect(config.hookPre).toBeUndefined();
      expect(config.hookPost).toBe('echo operator');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('label dd.hook.pre on container web');
      expect(warn.mock.calls[0][0]).not.toContain('echo baked');
      expect(warn.mock.calls[0][0]).not.toContain('echo operator');
      expect(recordHookAudit).toHaveBeenCalledTimes(1);
      const [action, auditContainer, status, details] = recordHookAudit.mock.calls[0];
      expect(action).toBe('hook-label-ignored');
      expect(auditContainer).toBe(container);
      expect(status).toBe('info');
      expect(details).toContain('(dd.hook.pre) on container web (container-id)');
      expect(details).not.toContain('echo');
    });

    test('lists every ignored key comma separated in the audit detail', async () => {
      const { executor, recordHookAudit } = createExecutor({
        inspectContainerSpec: vi.fn().mockResolvedValue({ Image: 'sha256:abc' }),
        inspectImageConfig: vi.fn().mockResolvedValue({
          Labels: { 'dd.hook.pre': 'a', 'dd.hook.post': 'b' },
        }),
      });
      await executor.resolveHookConfig(
        createContainer({ labels: { 'dd.hook.pre': 'a', 'dd.hook.post': 'b' } }),
      );
      expect(recordHookAudit.mock.calls[0][3]).toContain('(dd.hook.pre, dd.hook.post)');
    });

    test('works with a logger that has no warn method', async () => {
      const { executor } = createExecutor({
        getLogger: () => ({}),
        inspectContainerSpec: vi.fn().mockResolvedValue({ Image: 'sha256:abc' }),
        inspectImageConfig: vi.fn().mockResolvedValue({ Labels: { 'dd.hook.pre': 'echo pre' } }),
      });
      const config = await executor.resolveHookConfig(
        createContainer({ labels: { 'dd.hook.pre': 'echo pre' } }),
      );
      expect(config.hookPre).toBeUndefined();
    });

    test('works without a logger warn method', async () => {
      const { executor } = createExecutor({
        getLogger: () => undefined,
        inspectContainerSpec: vi.fn().mockResolvedValue({ Image: 'sha256:abc' }),
        inspectImageConfig: vi.fn().mockResolvedValue({ Labels: { 'dd.hook.pre': 'echo pre' } }),
      });
      const config = await executor.resolveHookConfig(
        createContainer({ labels: { 'dd.hook.pre': 'echo pre' } }),
      );
      expect(config.hookPre).toBeUndefined();
    });

    test('no audit row when nothing was ignored', async () => {
      const { executor, recordHookAudit } = createExecutor({
        inspectContainerSpec: vi.fn().mockResolvedValue({ Image: 'sha256:abc' }),
        inspectImageConfig: vi.fn().mockResolvedValue({ Labels: { 'dd.hook.pre': 'other' } }),
      });
      const config = await executor.resolveHookConfig(createContainer({ labels: hookLabels }));
      expect(config.hookPre).toBe('echo pre');
      expect(recordHookAudit).not.toHaveBeenCalled();
    });
  });

  describe('hook execution', () => {
    const hookConfig = {
      hookPre: 'echo pre',
      hookPost: 'echo post',
      hookPreAbort: true,
      hookTimeout: 1234,
      hookEnv: { DD_CONTAINER_NAME: 'web' },
    };

    test('passes command, timeout, env and label to runHook', async () => {
      const runHook = vi
        .fn()
        .mockResolvedValue({ exitCode: 0, timedOut: false, stdout: 'ok', stderr: '' });
      const { executor } = createExecutor({ runHook });
      const result = await executor.executeHook('echo hi', hookConfig, 'pre-update', 'Pre-update');
      expect(runHook).toHaveBeenCalledWith('echo hi', {
        timeout: 1234,
        env: { DD_CONTAINER_NAME: 'web' },
        label: 'pre-update',
      });
      expect(result.stdout).toBe('ok');
    });

    test('a timeout wins over the exit code in the failure message', async () => {
      const { executor } = createExecutor({
        runHook: vi
          .fn()
          .mockResolvedValue({ exitCode: 0, timedOut: true, stdout: '', stderr: 'late' }),
      });
      const error = await executor
        .executeHook('x', hookConfig, 'pre-update', 'Pre-update')
        .catch((e: unknown) => e);
      expect(error).toMatchObject({
        code: 'hook-execution-failed',
        source: 'HookExecutor',
        message: 'Pre-update hook timed out after 1234ms',
      });
    });

    test('a non-zero exit reports the code and stderr', async () => {
      const { executor } = createExecutor({
        runHook: vi
          .fn()
          .mockResolvedValue({ exitCode: 3, timedOut: false, stdout: '', stderr: 'bad' }),
      });
      const error = await executor
        .executeHook('x', hookConfig, 'post-update', 'Post-update')
        .catch((e: unknown) => e);
      expect(error).toMatchObject({
        code: 'hook-execution-failed',
        source: 'HookExecutor',
        message: 'Post-update hook exited with code 3: bad',
      });
    });

    test('pre hook audit detail is trimmed and empty output leaves no trailing space', async () => {
      const runHook = vi
        .fn()
        .mockResolvedValueOnce({ exitCode: 0, timedOut: false, stdout: '', stderr: '' })
        .mockResolvedValueOnce({ exitCode: 0, timedOut: false, stdout: 'done\n', stderr: '' });
      const { executor, recordHookAudit } = createExecutor({ runHook });
      const container = createContainer();
      const warn = vi.fn();
      await executor.runPreUpdateHook(container, hookConfig, { warn });
      await executor.runPreUpdateHook(container, hookConfig, { warn });
      expect(recordHookAudit.mock.calls[0]).toEqual([
        'hook-pre-success',
        container,
        'success',
        'Pre-update hook completed:',
      ]);
      expect(recordHookAudit.mock.calls[1][3]).toBe('Pre-update hook completed: done');
      expect(warn).not.toHaveBeenCalled();
    });

    test('post hook audit detail is trimmed and empty output leaves no trailing space', async () => {
      const runHook = vi
        .fn()
        .mockResolvedValueOnce({ exitCode: 0, timedOut: false, stdout: '', stderr: '' })
        .mockResolvedValueOnce({ exitCode: 0, timedOut: false, stdout: 'done\n', stderr: '' });
      const { executor, recordHookAudit } = createExecutor({ runHook });
      const container = createContainer();
      const warn = vi.fn();
      await executor.runPostUpdateHook(container, hookConfig, { warn });
      await executor.runPostUpdateHook(container, hookConfig, { warn });
      expect(recordHookAudit.mock.calls[0]).toEqual([
        'hook-post-success',
        container,
        'success',
        'Post-update hook completed:',
      ]);
      expect(recordHookAudit.mock.calls[1][3]).toBe('Post-update hook completed: done');
    });

    test('pre hook failure with abort rethrows after auditing and warning', async () => {
      const { executor, recordHookAudit } = createExecutor({
        runHook: vi
          .fn()
          .mockResolvedValue({ exitCode: 1, timedOut: false, stdout: '', stderr: 'nope' }),
      });
      const warn = vi.fn();
      const container = createContainer();
      await expect(executor.runPreUpdateHook(container, hookConfig, { warn })).rejects.toThrow(
        'Pre-update hook exited with code 1: nope',
      );
      expect(recordHookAudit).toHaveBeenCalledWith(
        'hook-pre-failed',
        container,
        'error',
        'Pre-update hook exited with code 1: nope',
      );
      expect(warn).toHaveBeenCalledWith('Pre-update hook exited with code 1: nope');
    });

    test('pre hook failure without abort is swallowed and not audited as success', async () => {
      const { executor, recordHookAudit } = createExecutor({
        runHook: vi
          .fn()
          .mockResolvedValue({ exitCode: 1, timedOut: false, stdout: '', stderr: 'nope' }),
      });
      const warn = vi.fn();
      await expect(
        executor.runPreUpdateHook(
          createContainer(),
          { ...hookConfig, hookPreAbort: false },
          { warn },
        ),
      ).resolves.toBeUndefined();
      expect(recordHookAudit).toHaveBeenCalledTimes(1);
      expect(recordHookAudit.mock.calls[0][0]).toBe('hook-pre-failed');
      expect(warn).toHaveBeenCalledTimes(1);
    });

    test('post hook failure is audited, warned and never thrown', async () => {
      const { executor, recordHookAudit } = createExecutor({
        runHook: vi.fn().mockResolvedValue({ exitCode: 2, timedOut: true, stdout: '', stderr: '' }),
      });
      const warn = vi.fn();
      const container = createContainer();
      await expect(
        executor.runPostUpdateHook(container, hookConfig, { warn }),
      ).resolves.toBeUndefined();
      expect(recordHookAudit).toHaveBeenCalledTimes(1);
      expect(recordHookAudit).toHaveBeenCalledWith(
        'hook-post-failed',
        container,
        'error',
        'Post-update hook timed out after 1234ms',
      );
      expect(warn).toHaveBeenCalledWith('Post-update hook timed out after 1234ms');
    });

    test('non-pipeline errors from runHook propagate untouched', async () => {
      const boom = new Error('spawn failed');
      const { executor, recordHookAudit } = createExecutor({
        runHook: vi.fn().mockRejectedValue(boom),
      });
      const warn = vi.fn();
      await expect(executor.runPreUpdateHook(createContainer(), hookConfig, { warn })).rejects.toBe(
        boom,
      );
      await expect(
        executor.runPostUpdateHook(createContainer(), hookConfig, { warn }),
      ).rejects.toBe(boom);
      expect(recordHookAudit).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    });

    test('hooks are skipped when no command is configured', async () => {
      const runHook = vi.fn();
      const { executor, recordHookAudit } = createExecutor({ runHook });
      const warn = vi.fn();
      await executor.runPreUpdateHook(
        createContainer(),
        { ...hookConfig, hookPre: undefined },
        { warn },
      );
      await executor.runPostUpdateHook(
        createContainer(),
        { ...hookConfig, hookPost: '' },
        { warn },
      );
      expect(runHook).not.toHaveBeenCalled();
      expect(recordHookAudit).not.toHaveBeenCalled();
    });
  });
});
