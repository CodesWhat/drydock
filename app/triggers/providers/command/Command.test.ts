import { execFile as realExecFile } from 'node:child_process';
import joi from 'joi';
import { ddEnvVars } from '../../../configuration/index.js';
import { createChildProcessCallbackMock } from '../../../test/notification-provider-mocks.js';

var childProcessMockControl = vi.hoisted(() => ({
  execCalls: 0,
  execFileCalls: 0,
  execImpl: null as null | ((...args: unknown[]) => unknown),
  execFileImpl: null as null | ((...args: unknown[]) => unknown),
}));

vi.mock('node:child_process', async () => {
  var actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  var exec = (...args: unknown[]) => {
    childProcessMockControl.execCalls += 1;
    if (childProcessMockControl.execImpl !== null) {
      return childProcessMockControl.execImpl(...args);
    }
    return (actual.exec as (...callArgs: unknown[]) => unknown)(...args);
  };
  var execFile = (...args: unknown[]) => {
    childProcessMockControl.execFileCalls += 1;
    if (childProcessMockControl.execFileImpl !== null) {
      return childProcessMockControl.execFileImpl(...args);
    }
    return (actual.execFile as (...callArgs: unknown[]) => unknown)(...args);
  };

  return {
    ...actual,
    exec,
    execFile,
    default: {
      ...(actual as unknown as Record<string, unknown>),
      exec,
      execFile,
    },
  };
});

import Command, { resetShellExecutionWarningStateForTests } from './Command.js';

const command = new Command();

const configurationValid = {
  cmd: 'echo "hello"',
  timeout: 60000,
  shell: '/bin/sh',
  env: [],
  threshold: 'all',
  mode: 'simple',
  once: true,
  auto: 'all',
  order: 100,
  simpletitle:
    '${isDigestUpdate ? container.notificationAgentPrefix + "New image available for container " + container.name + container.notificationWatcherSuffix + " (tag " + currentTag + ")" : container.notificationAgentPrefix + "New " + updateKindLabel + " found for container " + container.name + container.notificationWatcherSuffix}',
  simplebody:
    '${isDigestUpdate ? container.notificationAgentPrefix + "Container " + container.name + container.notificationWatcherSuffix + " running tag " + currentTag + " has a newer image available" + digestVersionNote : container.notificationAgentPrefix + "Container " + container.name + container.notificationWatcherSuffix + " running with " + container.updateKind.kind + " " + container.updateKind.localValue + " can be updated to " + container.updateKind.kind + " " + container.updateKind.remoteValue + updateKindNote}${container.securityFastLane ? " (security fast lane: fixes " + container.securityFastLane.fixedCount + " critical or high vulnerabilities)" : ""}${container.result && container.result.link ? "\\n" + container.result.link : ""}',
  batchtitle: '${containers.length} updates available',
  resolvenotifications: false,
  securitymode: 'simple',
  digestcron: '0 8 * * *',
};

beforeEach(async () => {
  vi.resetAllMocks();
  childProcessMockControl.execCalls = 0;
  childProcessMockControl.execFileCalls = 0;
  childProcessMockControl.execImpl = null;
  childProcessMockControl.execFileImpl = null;
  resetShellExecutionWarningStateForTests();
});

test('validateConfiguration should return validated configuration when valid', async () => {
  const validatedConfiguration = command.validateConfiguration(configurationValid);
  expect(validatedConfiguration).toStrictEqual(configurationValid);
});

test('validateConfiguration should apply_default_configuration', async () => {
  const validatedConfiguration = command.validateConfiguration({
    cmd: configurationValid.cmd,
  });
  expect(validatedConfiguration).toStrictEqual(configurationValid);
});

test('validateConfiguration should throw error when invalid', async () => {
  const configuration = {
    command: 123456789,
  };
  expect(() => {
    command.validateConfiguration(configuration);
  }).toThrowError(joi.ValidationError);
});

test('should log shell execution security warning once on first command trigger execution', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', {
    cmd: 'echo test',
    shell: '/bin/sh',
  });
  const warnSpy = vi.spyOn(cmd.log, 'warn');

  await cmd.trigger({ name: 'test', id: '1' });
  await cmd.trigger({ name: 'test', id: '2' });

  const securityWarningCalls = warnSpy.mock.calls.filter(([message]) =>
    String(message).includes('Security: Command trigger executes DD_ACTION_COMMAND_* cmd'),
  );
  expect(securityWarningCalls).toHaveLength(1);
});

test('should trigger with container', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo test' });
  const logSpy = vi.spyOn(cmd.log, 'info');

  const container = { name: 'test', id: '123' };
  await cmd.trigger(container);

  expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Command completed'));
});

test('should trigger batch with containers', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo batch' });
  const logSpy = vi.spyOn(cmd.log, 'info');

  const containers = [{ name: 'test1' }, { name: 'test2' }];
  await cmd.triggerBatch(containers);

  expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Command completed'));
});

test('should handle command execution error', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', {
    cmd: 'invalid-command',
  });
  const logSpy = vi.spyOn(cmd.log, 'warn');

  const container = { name: 'test' };
  await expect(cmd.trigger(container)).rejects.toThrow('Command execution failed');

  expect(logSpy).toHaveBeenCalledWith('Command execution failed');
});

test('runCommand should log execFile callback errors and reject', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', {
    cmd: 'exit 1',
  });
  const logSpy = vi.spyOn(cmd.log, 'warn');
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    error: new Error('command failed'),
  });

  await expect(cmd.trigger({ name: 'test' })).rejects.toThrow('Command execution failed');
  expect(logSpy).toHaveBeenCalledWith('Command execution failed');
});

test('should log stderr when present', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', {
    cmd: 'echo warning >&2',
  });
  const logSpy = vi.spyOn(cmd.log, 'warn');

  const container = { name: 'test' };
  await cmd.trigger(container);

  expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('stderr'));
});

test('should not include child-process stdout or stderr in execution logs', async () => {
  const outputSecret = 'configured-output-token';
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo test' });
  const infoSpy = vi.spyOn(cmd.log, 'info');
  const warnSpy = vi.spyOn(cmd.log, 'warn');
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    stdout: `stdout ${outputSecret}`,
    stderr: `stderr ${outputSecret}`,
  });

  await cmd.trigger({ name: 'test' });

  expect(JSON.stringify([...infoSpy.mock.calls, ...warnSpy.mock.calls])).not.toContain(
    outputSecret,
  );
  expect(infoSpy).toHaveBeenCalledWith('Command completed with stdout');
  expect(warnSpy).toHaveBeenCalledWith('Command completed with stderr');
});

test('should not include the configured command in execution logs', async () => {
  const secretCommand = 'curl https://hooks.example.com/secret-token';
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: secretCommand });
  const infoSpy = vi.spyOn(cmd.log, 'info');
  const warnSpy = vi.spyOn(cmd.log, 'warn');
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({ stdout: 'ok' });

  await cmd.trigger({ name: 'test' });

  expect(JSON.stringify([...infoSpy.mock.calls, ...warnSpy.mock.calls])).not.toContain(
    secretCommand,
  );
});

test('should not include a failed configured command in execution logs', async () => {
  const secretCommand = 'curl https://hooks.example.com/secret-token';
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: secretCommand });
  const warnSpy = vi.spyOn(cmd.log, 'warn');
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    error: new Error(`Command failed: /bin/sh -c ${secretCommand}`),
  });

  const failure = await cmd.trigger({ name: 'test' }).catch((error: Error) => error);

  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).not.toContain(secretCommand);
  expect((failure as Error).cause).toBeUndefined();
  expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(secretCommand);
});

test.each([
  [{ code: 2 }, 'Command execution failed (exit code 2)'],
  [{ killed: true }, 'Command execution failed (timed out)'],
  [{ signal: 'SIGTERM' }, 'Command execution failed (timed out)'],
  [{ code: 'ENOENT' }, 'Command execution failed'],
  [undefined, 'Command execution failed'],
])('runCommand rejects with a sanitized message for %j', async (error, message) => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo test' });
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    error: Object.assign(new Error('Command failed: /bin/sh -c echo test'), error),
  });

  await expect(cmd.runCommand({})).rejects.toThrow(new Error(message));
});

test('triggerBatch rejects with a sanitized error so the batch retry path runs', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo secret' });
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    error: Object.assign(new Error('Command failed: /bin/sh -c echo secret'), { code: 1 }),
  });

  await expect(cmd.triggerBatch([{ name: 'a' }, { name: 'b' }])).rejects.toThrow(
    new Error('Command execution failed (exit code 1)'),
  );
});

test('runCommand should use execFile with shell and -c arguments', async () => {
  childProcessMockControl.execImpl = (
    _: unknown,
    __: unknown,
    callback: (...args: unknown[]) => void,
  ) => {
    setImmediate(() => callback(null, '', ''));
    return { pid: 1 };
  };
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    stdout: 'ok',
    onCall: (file, args, options) => {
      expect(file).toBe('/bin/sh');
      expect(args).toStrictEqual(['-c', 'echo test']);
      expect((options as { timeout?: number }).timeout).toBe(1234);

      const env = (options as { env?: Record<string, string | undefined> }).env;
      expect(env?.name).toBe('test');
      expect(env?.id).toBe('123');
    },
  });

  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', {
    cmd: 'echo test',
    shell: '/bin/sh',
    timeout: 1234,
  });

  await cmd.trigger({ name: 'test', id: '123' });

  expect(childProcessMockControl.execFileCalls).toBe(1);
  expect(childProcessMockControl.execCalls).toBe(0);
});

test('runCommand should coerce null, numeric, and control-character env values', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo test' });

  let capturedEnv: Record<string, string | undefined> | undefined;
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    onCall: (_file, _args, options) => {
      capturedEnv = (options as { env?: Record<string, string | undefined> }).env;
    },
  });

  await cmd.runCommand({
    control_value: 'a\x00b\x1bc\x7fd',
    null_value: null,
    number_value: 42,
    undefined_value: undefined,
  });

  expect(capturedEnv?.null_value).toBe('');
  expect(capturedEnv?.number_value).toBe('42');
  expect(capturedEnv?.control_value).toBe('a_b_c_d');
  expect(capturedEnv?.undefined_value).toBeUndefined();
});

test('trigger should sanitize shell metacharacters from container-derived env vars', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo test' });

  let capturedEnv: Record<string, string | undefined> | undefined;
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    onCall: (_file, _args, options) => {
      capturedEnv = (options as { env?: Record<string, string | undefined> }).env;
    },
  });

  await cmd.trigger({
    id: '123',
    name: 'test',
    watcher: 'local',
    image: {
      id: 'image-123',
      registry: { name: 'hub', url: 'https://registry.example.test' },
      name: 'library/nginx',
      tag: {
        value: '1.0.0$(touch /tmp/drydock-pwn)`id`',
        semver: false,
      },
      digest: { watch: false },
      architecture: 'amd64',
      os: 'linux',
    },
    result: {
      tag: '2.0.0; touch /tmp/drydock-pwn',
    },
    updateAvailable: true,
    updateKind: {
      kind: 'tag',
      localValue: '1.0.0$(touch /tmp/drydock-pwn)',
      remoteValue: '2.0.0`id`',
    },
  });

  const shellMetacharacters = /[$`;()]/u;
  expect(capturedEnv?.image_tag_value).not.toMatch(shellMetacharacters);
  expect(capturedEnv?.result_tag).not.toMatch(shellMetacharacters);
  expect(capturedEnv?.update_kind_local_value).not.toMatch(shellMetacharacters);
  expect(capturedEnv?.update_kind_remote_value).not.toMatch(shellMetacharacters);
  expect(capturedEnv?.container_json).not.toContain('$(touch /tmp/drydock-pwn)');
  expect(capturedEnv?.container_json).not.toContain('; touch /tmp/drydock-pwn');
  expect(capturedEnv?.container_json).not.toContain('`id`');
});

test('triggerBatch should pass dd_title env var when runtimeContext.title is set', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo batch' });

  let capturedEnv: Record<string, string | undefined> | undefined;
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    pid: 42,
    onCall: (_file, _args, options) => {
      capturedEnv = (options as { env?: Record<string, string | undefined> }).env;
    },
  });

  await cmd.triggerBatch([{ name: 'c1' }], {
    title: 'Security scan: 1 finding',
    eventKind: 'security-alert-digest',
  });

  expect(capturedEnv?.dd_title).toBe('Security scan: 1 finding');
  expect(capturedEnv?.dd_body).toBeUndefined();
  expect(capturedEnv?.dd_event_kind).toBe('security-alert-digest');
});

test('triggerBatch should pass dd_body env var when runtimeContext.body is set', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo batch' });

  let capturedEnv: Record<string, string | undefined> | undefined;
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    pid: 42,
    onCall: (_file, _args, options) => {
      capturedEnv = (options as { env?: Record<string, string | undefined> }).env;
    },
  });

  await cmd.triggerBatch([{ name: 'c1' }], { body: '- app1: 1 critical' });

  expect(capturedEnv?.dd_body).toBe('- app1: 1 critical');
  expect(capturedEnv?.dd_title).toBeUndefined();
  expect(capturedEnv?.dd_event_kind).toBeUndefined();
});

test('triggerBatch should pass all three env vars when full runtimeContext is set', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo batch' });

  let capturedEnv: Record<string, string | undefined> | undefined;
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    pid: 42,
    onCall: (_file, _args, options) => {
      capturedEnv = (options as { env?: Record<string, string | undefined> }).env;
    },
  });

  await cmd.triggerBatch([{ name: 'c1' }], {
    title: 'Security scan: 1 finding',
    body: '- app1: 1 critical',
    eventKind: 'security-alert-digest',
  });

  expect(capturedEnv?.dd_title).toBe('Security scan: 1 finding');
  expect(capturedEnv?.dd_body).toBe('- app1: 1 critical');
  expect(capturedEnv?.dd_event_kind).toBe('security-alert-digest');
});

test('triggerBatch should not set runtimeContext env vars when runtimeContext is omitted', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo batch' });

  let capturedEnv: Record<string, string | undefined> | undefined;
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    pid: 42,
    onCall: (_file, _args, options) => {
      capturedEnv = (options as { env?: Record<string, string | undefined> }).env;
    },
  });

  await cmd.triggerBatch([{ name: 'c1' }]);

  expect(capturedEnv?.dd_title).toBeUndefined();
  expect(capturedEnv?.dd_body).toBeUndefined();
  expect(capturedEnv?.dd_event_kind).toBeUndefined();
});

test('runCommand should coerce non-string stdout/stderr values to empty strings', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo test' });
  const logInfoSpy = vi.spyOn(cmd.log, 'info');
  const logWarnSpy = vi.spyOn(cmd.log, 'warn');

  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    stdout: Buffer.from('ok'),
    stderr: Buffer.from('warn'),
  });

  await cmd.trigger({ name: 'test', id: '123' });

  expect(logInfoSpy).not.toHaveBeenCalledWith(expect.stringContaining('stdout'));
  expect(logWarnSpy).not.toHaveBeenCalledWith(expect.stringContaining('stderr'));
});

// ---- Security: env isolation (finding 1) ----

test('env isolation: DD_* secrets are NOT present in the child env by default', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo test' });

  const originalSecret = process.env.DD_REGISTRY_HUB_PASSWORD;
  process.env.DD_REGISTRY_HUB_PASSWORD = 'super-secret-token';

  let capturedEnv: Record<string, string | undefined> | undefined;
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    onCall: (_file, _args, options) => {
      capturedEnv = (options as { env?: Record<string, string | undefined> }).env;
    },
  });

  try {
    await cmd.trigger({ name: 'test' });
    expect(capturedEnv?.DD_REGISTRY_HUB_PASSWORD).toBeUndefined();
  } finally {
    if (originalSecret === undefined) {
      delete process.env.DD_REGISTRY_HUB_PASSWORD;
    } else {
      process.env.DD_REGISTRY_HUB_PASSWORD = originalSecret;
    }
    childProcessMockControl.execFileImpl = null;
  }
});

test('env isolation: PATH is present in the child env', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo test' });

  const originalPath = process.env.PATH;
  process.env.PATH = '/usr/local/bin:/usr/bin:/bin';

  let capturedEnv: Record<string, string | undefined> | undefined;
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    onCall: (_file, _args, options) => {
      capturedEnv = (options as { env?: Record<string, string | undefined> }).env;
    },
  });

  try {
    await cmd.trigger({ name: 'test' });
    expect(capturedEnv?.PATH).toBe('/usr/local/bin:/usr/bin:/bin');
  } finally {
    if (originalPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = originalPath;
    }
    childProcessMockControl.execFileImpl = null;
  }
});

test('env isolation: drydock container variables (name, image_name, etc.) are present', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo test' });

  let capturedEnv: Record<string, string | undefined> | undefined;
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    onCall: (_file, _args, options) => {
      capturedEnv = (options as { env?: Record<string, string | undefined> }).env;
    },
  });

  try {
    await cmd.trigger({
      name: 'mycontainer',
      id: 'abc123',
      image: {
        name: 'library/nginx',
        tag: { value: '1.25.0', semver: true },
        registry: { name: 'hub', url: 'https://registry.example.test' },
        digest: { watch: false },
        architecture: 'amd64',
        os: 'linux',
      },
    });
    expect(capturedEnv?.name).toBe('mycontainer');
    expect(capturedEnv?.id).toBe('abc123');
    expect(capturedEnv?.image_name).toBe('library/nginx');
    expect(capturedEnv?.image_tag_value).toBe('1.25.0');
    expect(capturedEnv?.container_json).toBeDefined();
  } finally {
    childProcessMockControl.execFileImpl = null;
  }
});

test('env isolation: extra env keys configured via env option pass through', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', {
    cmd: 'echo test',
    env: 'MY_CUSTOM_VAR,ANOTHER_VAR',
  });

  const originalCustom = process.env.MY_CUSTOM_VAR;
  const originalAnother = process.env.ANOTHER_VAR;
  const originalSecret = process.env.DD_SECRET_TOKEN;
  process.env.MY_CUSTOM_VAR = 'custom-value';
  process.env.ANOTHER_VAR = 'another-value';
  process.env.DD_SECRET_TOKEN = 'should-not-leak';

  let capturedEnv: Record<string, string | undefined> | undefined;
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    onCall: (_file, _args, options) => {
      capturedEnv = (options as { env?: Record<string, string | undefined> }).env;
    },
  });

  try {
    await cmd.trigger({ name: 'test' });
    expect(capturedEnv?.MY_CUSTOM_VAR).toBe('custom-value');
    expect(capturedEnv?.ANOTHER_VAR).toBe('another-value');
    expect(capturedEnv?.DD_SECRET_TOKEN).toBeUndefined();
  } finally {
    if (originalCustom === undefined) delete process.env.MY_CUSTOM_VAR;
    else process.env.MY_CUSTOM_VAR = originalCustom;
    if (originalAnother === undefined) delete process.env.ANOTHER_VAR;
    else process.env.ANOTHER_VAR = originalAnother;
    if (originalSecret === undefined) delete process.env.DD_SECRET_TOKEN;
    else process.env.DD_SECRET_TOKEN = originalSecret;
    childProcessMockControl.execFileImpl = null;
  }
});

test('env isolation: extra env key that is not set in process.env is silently ignored', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', {
    cmd: 'echo test',
    env: 'NONEXISTENT_VAR_XYZ',
  });

  delete process.env.NONEXISTENT_VAR_XYZ;

  let capturedEnv: Record<string, string | undefined> | undefined;
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    onCall: (_file, _args, options) => {
      capturedEnv = (options as { env?: Record<string, string | undefined> }).env;
    },
  });

  try {
    await cmd.trigger({ name: 'test' });
    expect(capturedEnv?.NONEXISTENT_VAR_XYZ).toBeUndefined();
  } finally {
    childProcessMockControl.execFileImpl = null;
  }
});

test('env isolation: env option accepts an array of key names', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo test', env: ['MY_ARR_VAR'] });

  const originalVal = process.env.MY_ARR_VAR;
  process.env.MY_ARR_VAR = 'array-value';

  let capturedEnv: Record<string, string | undefined> | undefined;
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    onCall: (_file, _args, options) => {
      capturedEnv = (options as { env?: Record<string, string | undefined> }).env;
    },
  });

  try {
    await cmd.trigger({ name: 'test' });
    expect(capturedEnv?.MY_ARR_VAR).toBe('array-value');
  } finally {
    if (originalVal === undefined) delete process.env.MY_ARR_VAR;
    else process.env.MY_ARR_VAR = originalVal;
    childProcessMockControl.execFileImpl = null;
  }
});

test('validateConfiguration accepts env as comma-separated string', () => {
  const cmd = new Command();
  const result = cmd.validateConfiguration({ cmd: 'echo test', env: 'VAR1,VAR2' });
  expect(result.env).toStrictEqual(['VAR1', 'VAR2']);
});

test('validateConfiguration accepts env as array', () => {
  const cmd = new Command();
  const result = cmd.validateConfiguration({ cmd: 'echo test', env: ['VAR1', 'VAR2'] });
  expect(result.env).toStrictEqual(['VAR1', 'VAR2']);
});

test('validateConfiguration defaults env to empty array when not set', () => {
  const cmd = new Command();
  const result = cmd.validateConfiguration({ cmd: 'echo test' });
  expect(result.env).toStrictEqual([]);
});

test('trigger should strip word-splitting, globbing and leading dashes from container fields', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo test' });

  let capturedEnv: Record<string, string | undefined> | undefined;
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    onCall: (_file, _args, options) => {
      capturedEnv = (options as { env?: Record<string, string | undefined> }).env;
    },
  });

  await cmd.trigger({
    id: '123',
    name: 'test',
    watcher: 'local',
    displayName: 'name with spaces',
    image: {
      id: 'image-123',
      registry: { name: 'hub', url: 'https://registry.example.test' },
      name: '--registry evil.example/backdoor *',
      tag: { value: '1.0.0', semver: false },
      digest: { watch: false },
      architecture: 'amd64',
      os: 'linux',
    },
    result: { tag: 'a b' },
    updateAvailable: true,
  });

  expect(capturedEnv?.image_name).toBe('registry_evil.example/backdoor__');
  expect(capturedEnv?.result_tag).toBe('a_b');
  expect(capturedEnv?.image_name).not.toMatch(/^-/u);
  expect(capturedEnv?.image_name).not.toMatch(/[\s*?[\]{}~\\"']/u);
  expect(capturedEnv?.result_tag).not.toMatch(/\s/u);
});

test('a sanitized value expands to exactly one word in a real shell', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo test' });

  let capturedEnv: Record<string, string | undefined> | undefined;
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    onCall: (_file, _args, options) => {
      capturedEnv = (options as { env?: Record<string, string | undefined> }).env;
    },
  });

  await cmd.trigger({
    id: '123',
    name: 'test',
    watcher: 'local',
    image: {
      id: 'image-123',
      registry: { name: 'hub', url: 'https://registry.example.test' },
      name: '--registry evil.example/backdoor *',
      tag: { value: '1.0.0', semver: false },
      digest: { watch: false },
      architecture: 'amd64',
      os: 'linux',
    },
    result: { tag: '2.0.0' },
    updateAvailable: true,
  });

  // The point is what a real shell does with the sanitized value, not what the
  // sanitizer returns. Unquoted, this used to expand to '--registry', then
  // 'evil.example/backdoor', then one word per file in the working directory.
  // Hand the captured env to an unmocked execFile.
  childProcessMockControl.execFileImpl = null;
  const stdout = await new Promise<string>((resolve, reject) => {
    realExecFile(
      '/bin/sh',
      ['-c', 'printf "[%s]\\n" $image_name'],
      { env: capturedEnv },
      (error, stdoutOutput) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(String(stdoutOutput));
      },
    );
  });

  expect(stdout.trim().split('\n')).toEqual(['[registry_evil.example/backdoor__]']);
});

test('JSON and digest message payloads keep their spaces and quotes', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo batch' });

  let capturedEnv: Record<string, string | undefined> | undefined;
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    pid: 42,
    onCall: (_file, _args, options) => {
      capturedEnv = (options as { env?: Record<string, string | undefined> }).env;
    },
  });

  await cmd.triggerBatch([{ name: 'c1' }], {
    title: 'Security scan: 1 finding',
    body: '- app1: 1 critical',
  });

  expect(capturedEnv?.dd_title).toBe('Security scan: 1 finding');
  expect(capturedEnv?.dd_body).toBe('- app1: 1 critical');
  expect(capturedEnv?.containers_json).toBe('[{"name":"c1"}]');
});

// ---- Update concurrency ----

test('runCommand defaults to concurrency 1: a second call waits for the first to finish', async () => {
  const prevConcurrency = ddEnvVars.DD_UPDATE_CONCURRENCY;
  delete ddEnvVars.DD_UPDATE_CONCURRENCY;
  try {
    const cmd = new Command();
    await cmd.register('trigger', 'command', 'test', { cmd: 'echo test' });

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    childProcessMockControl.execFileImpl = (
      _file: unknown,
      _args: unknown,
      _options: unknown,
      callback: (...cbArgs: unknown[]) => void,
    ) => {
      firstGate.then(() => callback(null, '', ''));
      return { pid: 1 };
    };

    const first = cmd.runCommand({});
    await new Promise((resolve) => setImmediate(resolve));
    expect(childProcessMockControl.execFileCalls).toBe(1);

    const second = cmd.runCommand({});
    await new Promise((resolve) => setImmediate(resolve));
    // Second call is queued behind the semaphore; it must not have started yet.
    expect(childProcessMockControl.execFileCalls).toBe(1);

    releaseFirst();
    await first;
    await new Promise((resolve) => setImmediate(resolve));
    expect(childProcessMockControl.execFileCalls).toBe(2);

    await second;
  } finally {
    if (prevConcurrency === undefined) {
      delete ddEnvVars.DD_UPDATE_CONCURRENCY;
    } else {
      ddEnvVars.DD_UPDATE_CONCURRENCY = prevConcurrency;
    }
  }
});

test('a per-action concurrency override lets more than one command run at once', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo test', concurrency: 2 });

  let releaseBoth!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseBoth = resolve;
  });
  childProcessMockControl.execFileImpl = (
    _file: unknown,
    _args: unknown,
    _options: unknown,
    callback: (...cbArgs: unknown[]) => void,
  ) => {
    gate.then(() => callback(null, '', ''));
    return { pid: 1 };
  };

  const first = cmd.runCommand({});
  const second = cmd.runCommand({});
  await new Promise((resolve) => setImmediate(resolve));

  expect(childProcessMockControl.execFileCalls).toBe(2);

  releaseBoth();
  await Promise.all([first, second]);
});

test('a failing command releases its slot so a queued command still runs', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo test' });
  const warnSpy = vi.spyOn(cmd.log, 'warn');

  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    error: new Error('command failed'),
  });

  await expect(cmd.runCommand({})).rejects.toThrow('Command execution failed');
  expect(warnSpy).toHaveBeenCalledWith('Command execution failed');

  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({ stdout: 'ok' });
  await cmd.runCommand({});

  expect(childProcessMockControl.execFileCalls).toBe(2);
});

test('should report a timed out command that exits 0 on SIGTERM as failed', async () => {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', {
    cmd: "trap 'exit 0' TERM; while :; do sleep 0.05; done",
    timeout: 500,
  });

  await expect(cmd.trigger({ name: 'test' })).rejects.toThrow(
    'Command execution failed (timed out)',
  );
});
