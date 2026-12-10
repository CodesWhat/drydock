import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { resetAllowlistWarningStateForTests, runHook } from './HookRunner.js';

type ExecCallback = (...args: unknown[]) => void;
type ExecImpl = (
  file: string,
  args: readonly string[],
  options: Record<string, unknown>,
  callback: ExecCallback,
) => unknown;

const { childProcessControl, hookLogMock, logChildMock } = vi.hoisted(() => {
  const hookLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return {
    childProcessControl: { impl: null as null | ((...args: unknown[]) => unknown) },
    hookLogMock: hookLog,
    logChildMock: vi.fn(() => hookLog),
  };
});

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const { bridgeLegacyStub } = await import('./HookRunner.test.helpers.js');
  return {
    ...actual,
    spawn: (...args: unknown[]) => {
      if (childProcessControl.impl !== null) {
        return (
          bridgeLegacyStub(childProcessControl.impl as never) as (...a: unknown[]) => unknown
        )(...args);
      }
      return (actual.spawn as (...callArgs: unknown[]) => unknown)(...args);
    },
  };
});

vi.mock('../../log/index.js', () => ({
  default: {
    child: logChildMock,
  },
}));

const INVALID_MESSAGE =
  'Hook command contains unsupported shell syntax. Use a single command with arguments and optional $VAR expansions.';

function stubExec(
  outcome: { error?: unknown; stdout?: unknown; stderr?: unknown; child?: unknown } = {},
) {
  const calls: { file: string; args: readonly string[]; options: Record<string, unknown> }[] = [];
  const impl: ExecImpl = (file, args, options, callback) => {
    calls.push({ file, args, options });
    setImmediate(() => callback(outcome.error ?? null, outcome.stdout ?? '', outcome.stderr ?? ''));
    return outcome.child ?? { exitCode: 0 };
  };
  childProcessControl.impl = impl as (...args: unknown[]) => unknown;
  return calls;
}

describe('HookRunner mutation-pinned behavior', () => {
  const originalHooksEnabled = process.env.DD_HOOKS_ENABLED;
  const originalAllowed = process.env.DD_HOOKS_ALLOWED_COMMANDS;

  beforeEach(() => {
    hookLogMock.info.mockClear();
    hookLogMock.warn.mockClear();
    logChildMock.mockClear();
    childProcessControl.impl = null;
    process.env.DD_HOOKS_ENABLED = 'true';
    delete process.env.DD_HOOKS_ALLOWED_COMMANDS;
    resetAllowlistWarningStateForTests();
  });

  afterEach(() => {
    childProcessControl.impl = null;
  });

  afterAll(() => {
    if (originalHooksEnabled === undefined) {
      delete process.env.DD_HOOKS_ENABLED;
    } else {
      process.env.DD_HOOKS_ENABLED = originalHooksEnabled;
    }
    if (originalAllowed === undefined) {
      delete process.env.DD_HOOKS_ALLOWED_COMMANDS;
    } else {
      process.env.DD_HOOKS_ALLOWED_COMMANDS = originalAllowed;
    }
  });

  describe('allowlist warning', () => {
    test('warns once with the recommendation when the allowlist is unset', async () => {
      stubExec();

      await runHook('echo one', { label: 'a' });
      await runHook('echo two', { label: 'a' });

      expect(hookLogMock.warn).toHaveBeenCalledTimes(1);
      expect(hookLogMock.warn).toHaveBeenCalledWith(
        'DD_HOOKS_ALLOWED_COMMANDS is not set. Set it to a comma-separated list of allowed command names to restrict which binaries hook labels can invoke.',
      );
    });

    test('a freshly loaded module has not warned yet', async () => {
      vi.resetModules();
      const fresh = await import('./HookRunner.js');
      stubExec();

      await fresh.runHook('echo one', { label: 'a' });

      expect(hookLogMock.warn).toHaveBeenCalledTimes(1);
    });

    test('the test reset makes the next unset-allowlist run warn again', async () => {
      stubExec();

      await runHook('echo one', { label: 'a' });
      resetAllowlistWarningStateForTests();
      await runHook('echo two', { label: 'a' });

      expect(hookLogMock.warn).toHaveBeenCalledTimes(2);
    });

    test.each(['', '   ', '\t'])('treats a blank allowlist (%j) as unset', async (blank) => {
      process.env.DD_HOOKS_ALLOWED_COMMANDS = blank;
      const calls = stubExec();

      const result = await runHook('echo hi', { label: 'a' });

      expect(calls).toHaveLength(1);
      expect(result.exitCode).toBe(0);
      expect(hookLogMock.warn).toHaveBeenCalledTimes(1);
    });

    test('trims allowlist entries and ignores empty ones', async () => {
      process.env.DD_HOOKS_ALLOWED_COMMANDS = ' curl , echo ,, ';
      const calls = stubExec();

      const result = await runHook('echo hi', { label: 'a' });

      expect(calls).toHaveLength(1);
      expect(result.exitCode).toBe(0);
      expect(hookLogMock.warn).not.toHaveBeenCalled();
    });

    test('matches the first token after leading whitespace and passes the command through untouched', async () => {
      process.env.DD_HOOKS_ALLOWED_COMMANDS = 'echo';
      const calls = stubExec();

      const result = await runHook('  echo hi  ', { label: 'a' });

      expect(result.exitCode).toBe(0);
      expect(calls[0].args).toEqual(['-c', '  echo hi  ']);
    });

    test('denial names the offending token, returns empty stdout and does not run', async () => {
      process.env.DD_HOOKS_ALLOWED_COMMANDS = 'echo';
      const calls = stubExec();

      const result = await runHook('rm -rf /tmp/x', { label: 'lbl' });

      expect(calls).toHaveLength(0);
      expect(result).toStrictEqual({
        exitCode: 1,
        stdout: '',
        stderr: 'Hook command "rm" is not in DD_HOOKS_ALLOWED_COMMANDS allowlist',
        timedOut: false,
      });
      expect(hookLogMock.warn).toHaveBeenCalledWith(
        'Hook lbl failed with exit code 1: Hook command "rm" is not in DD_HOOKS_ALLOWED_COMMANDS allowlist',
      );
    });

    test('an allowlist entry never authorizes a different first token', async () => {
      process.env.DD_HOOKS_ALLOWED_COMMANDS = 'echo';
      const calls = stubExec();

      const result = await runHook('echoes hi', { label: 'a' });

      expect(calls).toHaveLength(0);
      expect(result.exitCode).toBe(1);
    });
  });

  describe('command validation', () => {
    test.each([
      ['tab between command and argument', 'echo\thello'],
      ['leading tab', '\techo hello'],
      ['tab between arguments', 'printf %s\ta\tb'],
    ])('accepts a tab as argument separator: %s', async (_name, command) => {
      const calls = stubExec();

      const result = await runHook(command, { label: 'a' });

      expect(calls).toHaveLength(1);
      expect(result.exitCode).toBe(0);
    });

    test.each([
      // A variable reference must end where its name ends. Anything after it
      // is still checked, so a separator or substitution cannot ride along.
      'echo $a ; whoami',
      'echo $a && whoami',
      'echo $ab | cat',
      'echo $a;',
      'echo "$a $(whoami)"',
      'echo "$a `whoami`"',
      'echo "${a} $(whoami)"',
      // The malformed $ forms are not variable references at all.
      'echo $(a}',
      'echo $12}',
      'echo "$(a}"',
      'echo "$12}"',
      'echo ${a',
      'echo ${a b}',
    ])('rejects unsafe syntax that follows a variable reference: %s', async (command) => {
      const calls = stubExec();

      const result = await runHook(command, { label: 'a' });

      expect(calls).toHaveLength(0);
      expect(result).toStrictEqual({
        exitCode: 1,
        stdout: '',
        stderr: INVALID_MESSAGE,
        timedOut: false,
      });
    });

    test.each([
      ['newline', "echo 'a\nb'"],
      ['carriage return', "echo 'a\rb'"],
      ['null byte', "echo 'a\0b'"],
    ])('rejects a %s even inside single quotes', async (_name, command) => {
      const calls = stubExec();

      const result = await runHook(command, { label: 'a' });

      expect(calls).toHaveLength(0);
      expect(result.stderr).toBe(INVALID_MESSAGE);
    });

    test('invalid command logs the failure with the label and the syntax message', async () => {
      stubExec();

      await runHook('echo a; id', { label: 'pre-update' });

      expect(hookLogMock.warn).toHaveBeenCalledWith(
        `Hook pre-update failed with exit code 1: ${INVALID_MESSAGE}`,
      );
    });
  });

  describe('execution contract', () => {
    test('runs /bin/sh -c with the command as one argument in its own process group', async () => {
      const calls = stubExec();

      await runHook('echo hi', { label: 'a' });

      expect(calls).toHaveLength(1);
      expect(calls[0].file).toBe('/bin/sh');
      expect(calls[0].args).toEqual(['-c', 'echo hi']);
      expect(calls[0].options.detached).toBe(true);
      expect(calls[0].options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
    });

    test('scopes the logger to the label', async () => {
      stubExec();

      await runHook('echo hi', { label: 'post-update', timeout: 1234 });

      expect(logChildMock).toHaveBeenCalledWith({ hook: 'post-update' });
    });

    test('passes only allowlisted parent variables plus the hook env', async () => {
      const secretKey = 'DRYDOCK_MUTANT_PROBE_VALUE';
      process.env[secretKey] = 'parent-only';
      const calls = stubExec();

      try {
        await runHook('echo hi', { label: 'a', env: { DD_CONTAINER_NAME: 'web' } });
      } finally {
        delete process.env[secretKey];
      }

      const env = calls[0].options.env as Record<string, string>;
      expect(env.DD_CONTAINER_NAME).toBe('web');
      expect(env[secretKey]).toBeUndefined();
    });

    test('env values are data: shell metacharacters in them are never executed', async () => {
      const hostile = 'web; echo INJECTED $(echo INJECTED) `echo INJECTED` && echo INJECTED';

      const result = await runHook('printf %s "$DD_CONTAINER_NAME"', {
        label: 'a',
        env: { DD_CONTAINER_NAME: hostile },
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(hostile);
    });

    test('a callback that fires before execFile returns still produces a result', async () => {
      childProcessControl.impl = ((
        _file: string,
        _args: readonly string[],
        _options: unknown,
        callback: ExecCallback,
      ) => {
        callback(null, 'sync-out', '');
        return { exitCode: 9 };
      }) as (...args: unknown[]) => unknown;

      const result = await runHook('echo hi', { label: 'a' });

      expect(result).toStrictEqual({
        exitCode: 0,
        stdout: 'sync-out',
        stderr: '',
        timedOut: false,
      });
    });
  });

  describe('result handling and logging', () => {
    beforeEach(() => {
      process.env.DD_HOOKS_ALLOWED_COMMANDS = 'echo';
    });

    test('success logs start and completion and nothing at warn', async () => {
      stubExec({ stdout: 'fine' });

      const result = await runHook('echo hi', { label: 'pre-update' });

      expect(result).toStrictEqual({ exitCode: 0, stdout: 'fine', stderr: '', timedOut: false });
      expect(hookLogMock.info).toHaveBeenCalledWith('Running pre-update hook');
      expect(hookLogMock.info).toHaveBeenCalledWith('Hook pre-update completed successfully');
      expect(hookLogMock.warn).not.toHaveBeenCalled();
    });

    test('a non-zero exit logs the code and stderr and is not reported as success', async () => {
      stubExec({
        error: Object.assign(new Error('failed'), { code: 3 }),
        stderr: 'boom',
      });

      const result = await runHook('echo hi', { label: 'pre-update' });

      expect(result.exitCode).toBe(3);
      expect(result.timedOut).toBe(false);
      expect(hookLogMock.warn).toHaveBeenCalledWith(
        'Hook pre-update failed with exit code 3: boom',
      );
      expect(hookLogMock.info).not.toHaveBeenCalledWith('Hook pre-update completed successfully');
    });

    test('disabled hooks log the skip and report the disabled message without running', async () => {
      process.env.DD_HOOKS_ENABLED = 'false';
      const calls = stubExec();

      const result = await runHook('echo hi', { label: 'pre-update' });

      expect(calls).toHaveLength(0);
      expect(result.exitCode).toBe(0);
      expect(hookLogMock.info).toHaveBeenCalledWith(
        'Skipping pre-update hook because DD_HOOKS_ENABLED is not true',
      );
    });
  });

  describe('output limits', () => {
    test('truncates stdout and stderr to exactly 10 KiB each', async () => {
      stubExec({ stdout: 'o'.repeat(20_000), stderr: 'e'.repeat(20_000) });

      const result = await runHook('echo hi', { label: 'a' });

      expect(result.stdout).toBe('o'.repeat(10 * 1024));
      expect(result.stderr).toBe('e'.repeat(10 * 1024));
    });

    test('keeps output under the limit unchanged', async () => {
      stubExec({ stdout: 'short', stderr: 'also short' });

      const result = await runHook('echo hi', { label: 'a' });

      expect(result.stdout).toBe('short');
      expect(result.stderr).toBe('also short');
    });

    test('a real hook that floods stdout is stopped at the 10 KiB buffer and fails', async () => {
      const result = await runHook('node -e "process.stdout.write(\'x\'.repeat(200000))"', {
        label: 'a',
      });

      expect(result.stdout.length).toBeGreaterThan(0);
      expect(result.stdout.length).toBeLessThanOrEqual(10 * 1024);
      expect(result.exitCode).toBe(1);
      expect(result.timedOut).toBe(false);
    });
  });
});
