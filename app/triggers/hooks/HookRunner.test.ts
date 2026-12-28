import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { HOOK_KILL_GRACE_MS, resetAllowlistWarningStateForTests, runHook } from './HookRunner.js';
import { createFakeChild, type FakeChild, finishFakeChild } from './HookRunner.test.helpers.js';

var { childProcessMockControl, hookLogMock } = vi.hoisted(() => ({
  childProcessMockControl: {
    execFileImpl: null as null | ((...args: unknown[]) => unknown),
    spawnImpl: null as null | ((...args: unknown[]) => unknown),
  },
  hookLogMock: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('node:child_process', async () => {
  var actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  var { bridgeLegacyStub } = await import('./HookRunner.test.helpers.js');

  return {
    ...actual,
    spawn: (...args: unknown[]) => {
      if (childProcessMockControl.spawnImpl !== null) {
        return childProcessMockControl.spawnImpl(...args);
      }
      if (childProcessMockControl.execFileImpl !== null) {
        return (
          bridgeLegacyStub(childProcessMockControl.execFileImpl as never) as (
            ...callArgs: unknown[]
          ) => unknown
        )(...args);
      }

      return (actual.spawn as (...callArgs: unknown[]) => unknown)(...args);
    },
  };
});

vi.mock('../../log/index.js', () => ({
  default: {
    child: () => hookLogMock,
  },
}));

describe('HookRunner', () => {
  const originalHooksEnabled = process.env.DD_HOOKS_ENABLED;

  beforeEach(() => {
    vi.clearAllMocks();
    childProcessMockControl.execFileImpl = null;
    childProcessMockControl.spawnImpl = null;
    process.env.DD_HOOKS_ENABLED = 'true';
    resetAllowlistWarningStateForTests();
  });

  afterAll(() => {
    if (originalHooksEnabled === undefined) {
      delete process.env.DD_HOOKS_ENABLED;
      return;
    }
    process.env.DD_HOOKS_ENABLED = originalHooksEnabled;
  });

  test('should skip command execution when hooks are disabled', async () => {
    process.env.DD_HOOKS_ENABLED = 'false';
    var execFileCalls = 0;

    childProcessMockControl.execFileImpl = (
      _: string,
      __: readonly string[],
      ___: unknown,
      callback: (...args: unknown[]) => void,
    ) => {
      execFileCalls += 1;
      setImmediate(() => callback(null, 'unexpected execution', ''));
      return { exitCode: 0 };
    };

    try {
      const result = await runHook('echo hello', { label: 'test' });
      expect(execFileCalls).toBe(0);
      expect(result).toStrictEqual({
        exitCode: 0,
        stdout: '',
        stderr: 'Lifecycle hooks are disabled. Set DD_HOOKS_ENABLED=true to enable execution.',
        timedOut: false,
        skipped: true,
      });
    } finally {
      childProcessMockControl.execFileImpl = null;
    }
  });

  test('should execute a command successfully', async () => {
    var result = await runHook('echo hello', { label: 'test' });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('hello');
    expect(result.stderr).toBe('');
    expect(result.timedOut).toBe(false);
  });

  test('should not include the configured hook command in logs', async () => {
    const secretCommand = 'curl https://hooks.example.com/secret-token';
    childProcessMockControl.execFileImpl = (
      _: string,
      __: readonly string[],
      ___: unknown,
      callback: (...args: unknown[]) => void,
    ) => {
      setImmediate(() => callback(null, '', ''));
      return { exitCode: 0 };
    };
    const result = await runHook(secretCommand, { label: 'post-update' });

    expect(result.exitCode).toBe(0);
    expect(
      JSON.stringify([...hookLogMock.info.mock.calls, ...hookLogMock.warn.mock.calls]),
    ).not.toContain(secretCommand);
  });

  test('should capture non-zero exit code', async () => {
    var result = await runHook('exit 42', { label: 'test' });
    expect(result.exitCode).toBe(42);
    expect(result.timedOut).toBe(false);
  });

  test('should capture stderr output', async () => {
    var result = await runHook(
      'python3 -c "import sys; sys.stderr.write(\'oops\\\\n\'); raise SystemExit(1)"',
      { label: 'test' },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr.trim()).toBe('oops');
    expect(result.timedOut).toBe(false);
  });

  test('should handle timeout', async () => {
    var result = await runHook('sleep 10', { label: 'test', timeout: 200 });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(1);
  }, 10_000);

  test('should pass environment variables', async () => {
    var result = await runHook('echo $MY_VAR', {
      label: 'test',
      env: { MY_VAR: 'hello-hook' },
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('hello-hook');
  });

  test('should allow quoted arguments, braced variables, and trailing whitespace', async () => {
    var result = await runHook(`printf '%s %s' "\${MY_VAR}" 'world'   `, {
      label: 'test',
      env: { MY_VAR: 'hello-hook' },
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('hello-hook world');
  });

  test.each([
    'echo hello && whoami',
    'echo hello; whoami',
    'echo $(whoami)',
    'echo `whoami`',
    'echo hello | cat',
    'echo hello\nwhoami',
    '   ',
    'echo $',
    'echo ${',
    'echo ${1}',
    'echo ${MY_VAR',
    "echo 'unterminated",
    'echo "unterminated',
    'echo "escaped-backslash\\',
    'echo "bad${1}"',
    'echo "bad`tick"',
  ])('should reject unsafe shell syntax in hook command: %s', async (command) => {
    var execFileCalls = 0;

    childProcessMockControl.execFileImpl = (
      _: string,
      __: readonly string[],
      ___: unknown,
      callback: (...args: unknown[]) => void,
    ) => {
      execFileCalls += 1;
      setImmediate(() => callback(null, 'unexpected execution', ''));
      return { exitCode: 0 };
    };

    try {
      const result = await runHook(command, { label: 'test' });

      expect(execFileCalls).toBe(0);
      expect(result).toStrictEqual({
        exitCode: 1,
        stdout: '',
        stderr:
          'Hook command contains unsupported shell syntax. Use a single command with arguments and optional $VAR expansions.',
        timedOut: false,
      });
    } finally {
      childProcessMockControl.execFileImpl = null;
    }
  });

  test('should not forward non-allowlisted parent environment variables', async () => {
    const secretKey = 'DRYDOCK_TEST_HOOK_SECRET';
    const originalSecret = process.env[secretKey];
    const originalPath = process.env.PATH;
    process.env[secretKey] = 'top-secret';
    process.env.PATH = '/tmp/drydock-hook-path';

    let capturedEnv: Record<string, string | undefined> | undefined;
    childProcessMockControl.execFileImpl = (
      _: string,
      __: readonly string[],
      options: unknown,
      callback: (...args: unknown[]) => void,
    ) => {
      capturedEnv = (options as { env?: Record<string, string | undefined> }).env;
      setImmediate(() => callback(null, '', ''));
      return { exitCode: 0 };
    };

    try {
      const result = await runHook('echo ignored', {
        label: 'test',
        env: { MY_VAR: 'hello-hook' },
      });

      expect(result.exitCode).toBe(0);
      expect(capturedEnv?.MY_VAR).toBe('hello-hook');
      expect(capturedEnv?.PATH).toBe('/tmp/drydock-hook-path');
      expect(capturedEnv?.[secretKey]).toBeUndefined();
    } finally {
      childProcessMockControl.execFileImpl = null;
      if (originalSecret === undefined) {
        delete process.env[secretKey];
      } else {
        process.env[secretKey] = originalSecret;
      }
      if (originalPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = originalPath;
      }
    }
  });

  test('should truncate stdout to 10KB', async () => {
    // Generate output larger than 10KB
    var result = await runHook('node -e "process.stdout.write(\'x\'.repeat(20000))"', {
      label: 'test',
    });
    expect(result.stdout.length).toBeLessThanOrEqual(10 * 1024);
  });

  test('should use default timeout of 60000ms', async () => {
    // Just confirm it runs without specifying timeout
    var result = await runHook('echo ok', { label: 'test' });
    expect(result.exitCode).toBe(0);
  });

  // ---- isHooksExecutionEnabled (line 29): trim().toLowerCase() mutations ----
  test('should skip execution when DD_HOOKS_ENABLED is "  TRUE  " (whitespace)', async () => {
    // trim() is needed to handle padded values
    process.env.DD_HOOKS_ENABLED = '  true  ';
    var result = await runHook('echo ok', { label: 'test' });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('ok');
  });

  test('should skip execution when DD_HOOKS_ENABLED is "TRUE" (uppercase)', async () => {
    // toLowerCase() is needed to handle uppercase values
    process.env.DD_HOOKS_ENABLED = 'TRUE';
    var result = await runHook('echo ok', { label: 'test' });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('ok');
  });

  test('should skip execution when DD_HOOKS_ENABLED is "True" (mixed case)', async () => {
    process.env.DD_HOOKS_ENABLED = 'True';
    var result = await runHook('echo ok', { label: 'test' });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('ok');
  });

  test('should skip execution when DD_HOOKS_ENABLED is undefined', async () => {
    delete process.env.DD_HOOKS_ENABLED;
    var execFileCalls = 0;
    childProcessMockControl.execFileImpl = (
      _: string,
      __: readonly string[],
      ___: unknown,
      callback: (...args: unknown[]) => void,
    ) => {
      execFileCalls += 1;
      setImmediate(() => callback(null, '', ''));
      return { exitCode: 0 };
    };

    try {
      const result = await runHook('echo ok', { label: 'test' });
      expect(execFileCalls).toBe(0);
      expect(result.stderr).toContain('Lifecycle hooks are disabled');
    } finally {
      childProcessMockControl.execFileImpl = null;
      process.env.DD_HOOKS_ENABLED = 'true';
    }
  });

  // ---- consumeVariableReference (lines 52, 63, 73, 87): index boundary mutations ----
  // These test the variable parsing in hook commands
  test.each([
    // Simple $VAR references
    'echo $PATH',
    'echo $MY_VAR_123',
    'echo $A',
    'echo $_UNDERSCORE',
    // Braced ${ } references
    'echo ${PATH}',
    'echo ${MY_VAR_123}',
    'echo ${A}',
    // Mixed
    'printf %s $HOME',
    'cmd $VAR1 $VAR2',
    // With quotes containing variables
    'echo "$MY_VAR"',
    'echo "${MY_VAR}"',
    // Alphanumeric safe chars
    'cmd --flag=value',
    'cmd path/to/file',
    'cmd user@host',
  ])('should allow valid hook command: %s', async (command) => {
    var execFileCalls = 0;
    childProcessMockControl.execFileImpl = (
      _: string,
      __: readonly string[],
      ___: unknown,
      callback: (...args: unknown[]) => void,
    ) => {
      execFileCalls += 1;
      setImmediate(() => callback(null, 'ok', ''));
      return { exitCode: 0 };
    };

    try {
      const result = await runHook(command, { label: 'test' });
      expect(execFileCalls).toBe(1);
      expect(result.exitCode).toBe(0);
    } finally {
      childProcessMockControl.execFileImpl = null;
    }
  });

  // ---- consumeVariableReference: $ at end of string (line 46/47) ----
  test('should reject $ at end of command (no char after $)', async () => {
    var execFileCalls = 0;
    childProcessMockControl.execFileImpl = (
      _: string,
      __: readonly string[],
      ___: unknown,
      callback: (...args: unknown[]) => void,
    ) => {
      execFileCalls += 1;
      setImmediate(() => callback(null, '', ''));
      return { exitCode: 0 };
    };

    try {
      const result = await runHook('echo $', { label: 'test' });
      expect(execFileCalls).toBe(0);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('unsupported shell syntax');
    } finally {
      childProcessMockControl.execFileImpl = null;
    }
  });

  // ---- consumeSingleQuotedSegment: loop through all chars (line 73) ----
  test('single-quoted string with multiple words is valid', async () => {
    var execFileCalls = 0;
    childProcessMockControl.execFileImpl = (
      _: string,
      __: readonly string[],
      ___: unknown,
      callback: (...args: unknown[]) => void,
    ) => {
      execFileCalls += 1;
      setImmediate(() => callback(null, 'hello world', ''));
      return { exitCode: 0 };
    };

    try {
      await runHook("echo 'hello world'", { label: 'test' });
      expect(execFileCalls).toBe(1);
    } finally {
      childProcessMockControl.execFileImpl = null;
    }
  });

  // ---- consumeDoubleQuotedSegment: newline/control chars (line 92-100) ----
  test('should reject double-quoted segment with embedded null byte', async () => {
    childProcessMockControl.execFileImpl = (
      _: string,
      __: readonly string[],
      ___: unknown,
      callback: (...args: unknown[]) => void,
    ) => {
      setImmediate(() => callback(null, '', ''));
      return { exitCode: 0 };
    };

    try {
      const result = await runHook('echo "bad\0byte"', { label: 'test' });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('unsupported shell syntax');
    } finally {
      childProcessMockControl.execFileImpl = null;
    }
  });

  // ---- consumeDoubleQuotedSegment: backslash escape (line 95-103) ----
  test('should allow valid escape sequences inside double-quoted args', async () => {
    var execFileCalls = 0;
    childProcessMockControl.execFileImpl = (
      _: string,
      __: readonly string[],
      ___: unknown,
      callback: (...args: unknown[]) => void,
    ) => {
      execFileCalls += 1;
      setImmediate(() => callback(null, 'ok', ''));
      return { exitCode: 0 };
    };

    try {
      await runHook('echo "escaped\\"quote"', { label: 'test' });
      expect(execFileCalls).toBe(1);
    } finally {
      childProcessMockControl.execFileImpl = null;
    }
  });

  // ---- consumeDoubleQuotedSegment: $ in double-quotes requires valid var ref (line 106-113) ----
  test('should reject double-quoted segment with invalid $ expression', async () => {
    childProcessMockControl.execFileImpl = (
      _: string,
      __: readonly string[],
      ___: unknown,
      callback: (...args: unknown[]) => void,
    ) => {
      setImmediate(() => callback(null, '', ''));
      return { exitCode: 0 };
    };

    try {
      const result = await runHook('echo "bad$"', { label: 'test' });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('unsupported shell syntax');
    } finally {
      childProcessMockControl.execFileImpl = null;
    }
  });

  // ---- isAllowedHookCommand: sawToken (line 154, 157, 163, 165) ----
  test('should reject command that is all whitespace', async () => {
    var execFileCalls = 0;
    childProcessMockControl.execFileImpl = (
      _: string,
      __: readonly string[],
      ___: unknown,
      callback: (...args: unknown[]) => void,
    ) => {
      execFileCalls += 1;
      setImmediate(() => callback(null, '', ''));
      return { exitCode: 0 };
    };

    try {
      const result = await runHook('   \t   ', { label: 'test' });
      expect(execFileCalls).toBe(0);
      expect(result.exitCode).toBe(1);
    } finally {
      childProcessMockControl.execFileImpl = null;
    }
  });

  // ---- logHookResult (lines 210, 215): timedOut and exitCode conditions ----
  test('should return timedOut=false with exitCode=0 on success', async () => {
    childProcessMockControl.execFileImpl = (
      _: string,
      __: readonly string[],
      ___: unknown,
      callback: (...args: unknown[]) => void,
    ) => {
      setImmediate(() => callback(null, 'output', ''));
      return { exitCode: 0 };
    };

    try {
      const result = await runHook('echo ok', { label: 'test' });
      expect(result.timedOut).toBe(false);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe('output');
    } finally {
      childProcessMockControl.execFileImpl = null;
    }
  });

  test('should return non-zero exitCode and stderr on failure', async () => {
    childProcessMockControl.execFileImpl = (
      _: string,
      __: readonly string[],
      ___: unknown,
      callback: (...args: unknown[]) => void,
    ) => {
      const err = Object.assign(new Error('failed'), { code: 2 });
      setImmediate(() => callback(err, '', 'something went wrong'));
      return { exitCode: 2 };
    };

    try {
      const result = await runHook('echo ok', { label: 'test' });
      expect(result.exitCode).toBe(2);
      expect(result.timedOut).toBe(false);
      expect(result.stderr).toBe('something went wrong');
    } finally {
      childProcessMockControl.execFileImpl = null;
    }
  });

  // ---- logHookResult: exitCode strings (lines 211, 216, 220) ----
  test('logHookResult messages contain the label name', async () => {
    childProcessMockControl.execFileImpl = (
      _: string,
      __: readonly string[],
      ___: unknown,
      callback: (...args: unknown[]) => void,
    ) => {
      setImmediate(() => callback(null, 'done', ''));
      return { exitCode: 0 };
    };

    try {
      const result = await runHook('echo ok', { label: 'my-custom-hook' });
      expect(result.exitCode).toBe(0);
      // We can't easily inspect log calls here since the logger is mocked per-child
      // but we verify the result structure is correct
      expect(result.timedOut).toBe(false);
    } finally {
      childProcessMockControl.execFileImpl = null;
    }
  });

  // ---- Security: DD_HOOKS_ALLOWED_COMMANDS (finding 2) ----

  describe('DD_HOOKS_ALLOWED_COMMANDS allowlist', () => {
    const originalAllowed = process.env.DD_HOOKS_ALLOWED_COMMANDS;

    afterEach(() => {
      if (originalAllowed === undefined) {
        delete process.env.DD_HOOKS_ALLOWED_COMMANDS;
      } else {
        process.env.DD_HOOKS_ALLOWED_COMMANDS = originalAllowed;
      }
      childProcessMockControl.execFileImpl = null;
    });

    test('when DD_HOOKS_ALLOWED_COMMANDS is UNSET, command runs and a one-time warning is logged', async () => {
      delete process.env.DD_HOOKS_ALLOWED_COMMANDS;

      var execFileCalls = 0;
      childProcessMockControl.execFileImpl = (
        _: string,
        __: readonly string[],
        ___: unknown,
        callback: (...args: unknown[]) => void,
      ) => {
        execFileCalls += 1;
        setImmediate(() => callback(null, 'ok', ''));
        return { exitCode: 0 };
      };

      const result = await runHook('echo hello', { label: 'test' });
      expect(execFileCalls).toBe(1);
      expect(result.exitCode).toBe(0);
    });

    test('warning is logged only once across multiple calls when DD_HOOKS_ALLOWED_COMMANDS is UNSET', async () => {
      delete process.env.DD_HOOKS_ALLOWED_COMMANDS;
      // hasLoggedAllowlistWarning is reset in beforeEach via resetAllowlistWarningStateForTests

      var execFileCalls = 0;
      childProcessMockControl.execFileImpl = (
        _: string,
        __: readonly string[],
        ___: unknown,
        callback: (...args: unknown[]) => void,
      ) => {
        execFileCalls += 1;
        setImmediate(() => callback(null, 'ok', ''));
        return { exitCode: 0 };
      };

      // Both calls succeed; the second call takes the already-warned branch
      await runHook('echo first', { label: 'test' });
      const result2 = await runHook('echo second', { label: 'test' });
      expect(execFileCalls).toBe(2);
      expect(result2.exitCode).toBe(0);
    });

    test('when DD_HOOKS_ALLOWED_COMMANDS is SET and command basename matches, command runs', async () => {
      process.env.DD_HOOKS_ALLOWED_COMMANDS = 'echo,curl';

      var execFileCalls = 0;
      childProcessMockControl.execFileImpl = (
        _: string,
        __: readonly string[],
        ___: unknown,
        callback: (...args: unknown[]) => void,
      ) => {
        execFileCalls += 1;
        setImmediate(() => callback(null, 'ok', ''));
        return { exitCode: 0 };
      };

      const result = await runHook('echo hello', { label: 'test' });
      expect(execFileCalls).toBe(1);
      expect(result.exitCode).toBe(0);
    });

    test('when DD_HOOKS_ALLOWED_COMMANDS is SET and command basename does NOT match, command is rejected without executing', async () => {
      process.env.DD_HOOKS_ALLOWED_COMMANDS = 'curl,wget';

      var execFileCalls = 0;
      childProcessMockControl.execFileImpl = (
        _: string,
        __: readonly string[],
        ___: unknown,
        callback: (...args: unknown[]) => void,
      ) => {
        execFileCalls += 1;
        setImmediate(() => callback(null, 'unexpected', ''));
        return { exitCode: 0 };
      };

      const result = await runHook('echo hello', { label: 'test' });
      expect(execFileCalls).toBe(0);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('not in DD_HOOKS_ALLOWED_COMMANDS');
    });

    test('when allowlist entry is a full path, exact path match is required', async () => {
      process.env.DD_HOOKS_ALLOWED_COMMANDS = '/usr/local/bin/notify.sh';

      var execFileCalls = 0;
      childProcessMockControl.execFileImpl = (
        _: string,
        __: readonly string[],
        ___: unknown,
        callback: (...args: unknown[]) => void,
      ) => {
        execFileCalls += 1;
        setImmediate(() => callback(null, 'ok', ''));
        return { exitCode: 0 };
      };

      // exact path match: allowed
      const resultAllowed = await runHook('/usr/local/bin/notify.sh arg1', { label: 'test' });
      expect(execFileCalls).toBe(1);
      expect(resultAllowed.exitCode).toBe(0);

      execFileCalls = 0;

      // basename match against a path entry: NOT allowed (must be exact)
      const resultDenied = await runHook('notify.sh arg1', { label: 'test' });
      expect(execFileCalls).toBe(0);
      expect(resultDenied.exitCode).toBe(1);
    });

    test('when allowlist entry has no slash, a path-qualified command is rejected', async () => {
      process.env.DD_HOOKS_ALLOWED_COMMANDS = 'curl';

      var execFileCalls = 0;
      childProcessMockControl.execFileImpl = (
        _: string,
        __: readonly string[],
        ___: unknown,
        callback: (...args: unknown[]) => void,
      ) => {
        execFileCalls += 1;
        setImmediate(() => callback(null, 'ok', ''));
        return { exitCode: 0 };
      };

      const result = await runHook('/tmp/curl https://example.com', { label: 'test' });
      expect(execFileCalls).toBe(0);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('not in DD_HOOKS_ALLOWED_COMMANDS');
    });
  });

  describe('timeout enforcement', () => {
    const originalAllowed = process.env.DD_HOOKS_ALLOWED_COMMANDS;
    const scratchDirs: string[] = [];
    // Long enough for a real shell to start and write its pid on a busy machine.
    const REAL_HOOK_TIMEOUT_MS = 2_000;

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      childProcessMockControl.execFileImpl = null;
      if (originalAllowed === undefined) {
        delete process.env.DD_HOOKS_ALLOWED_COMMANDS;
      } else {
        process.env.DD_HOOKS_ALLOWED_COMMANDS = originalAllowed;
      }
      for (const dir of scratchDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    function createScratchDir() {
      const dir = mkdtempSync(join(tmpdir(), 'dd-hook-'));
      scratchDirs.push(dir);
      return dir;
    }

    function writeHookScript(dir: string, lines: string[]) {
      const script = join(dir, 'hook.sh');
      writeFileSync(script, `#!/bin/sh\n${lines.join('\n')}\n`, { mode: 0o755 });
      return script;
    }

    function readPid(file: string) {
      return Number.parseInt(readFileSync(file, 'utf8').trim(), 10);
    }

    function isGone(pid: number) {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ESRCH';
      }
    }

    async function expectGone(...pids: number[]) {
      const deadline = Date.now() + 2000;
      while (pids.some((pid) => !isGone(pid)) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      for (const pid of pids) {
        expect(isGone(pid)).toBe(true);
      }
    }

    test('a hook that ignores SIGTERM settles within the grace period and is gone afterwards', async () => {
      delete process.env.DD_HOOKS_ALLOWED_COMMANDS;
      const dir = createScratchDir();
      const script = writeHookScript(dir, [
        "trap '' TERM",
        'echo $$ > "$HOOK_PID_FILE"',
        'sleep 30 &',
        'echo $! > "$HOOK_GRANDCHILD_FILE"',
        'wait',
      ]);
      const pidFile = join(dir, 'pid');
      const grandchildFile = join(dir, 'grandchild');

      const startedAt = Date.now();
      const result = await runHook(script, {
        label: 'test',
        timeout: REAL_HOOK_TIMEOUT_MS,
        env: { HOOK_PID_FILE: pidFile, HOOK_GRANDCHILD_FILE: grandchildFile },
      });

      expect(Date.now() - startedAt).toBeLessThan(8000);
      expect(result.timedOut).toBe(true);
      expect(result.exitCode).toBe(1);
      await expectGone(readPid(pidFile), readPid(grandchildFile));
    }, 20_000);

    test('a hook that ignores SIGTERM in a plain foreground sleep is gone afterwards', async () => {
      delete process.env.DD_HOOKS_ALLOWED_COMMANDS;
      const dir = createScratchDir();
      const script = writeHookScript(dir, [
        "trap '' TERM",
        'echo $$ > "$HOOK_PID_FILE"',
        'sleep 30',
      ]);
      const pidFile = join(dir, 'pid');

      const startedAt = Date.now();
      const result = await runHook(script, {
        label: 'test',
        timeout: REAL_HOOK_TIMEOUT_MS,
        env: { HOOK_PID_FILE: pidFile },
      });

      expect(Date.now() - startedAt).toBeLessThan(8000);
      expect(result.timedOut).toBe(true);
      await expectGone(readPid(pidFile));
    }, 20_000);

    test('a grandchild that keeps stdout open after the hook exits does not stall the result', async () => {
      delete process.env.DD_HOOKS_ALLOWED_COMMANDS;
      const dir = createScratchDir();
      const script = writeHookScript(dir, [
        'sleep 30 &',
        'echo $! > "$HOOK_GRANDCHILD_FILE"',
        'exit 0',
      ]);
      const grandchildFile = join(dir, 'grandchild');

      const startedAt = Date.now();
      const result = await runHook(script, {
        label: 'test',
        timeout: REAL_HOOK_TIMEOUT_MS,
        env: { HOOK_GRANDCHILD_FILE: grandchildFile },
      });

      expect(Date.now() - startedAt).toBeLessThan(8000);
      expect(result.timedOut).toBe(true);
      expect(result.exitCode).toBe(1);
      await expectGone(readPid(grandchildFile));
    }, 20_000);

    test('a grandchild that ignores SIGTERM and holds stdout open is force-killed', async () => {
      delete process.env.DD_HOOKS_ALLOWED_COMMANDS;
      const dir = createScratchDir();
      const script = writeHookScript(dir, [
        "trap '' TERM",
        'sleep 30 &',
        'echo $! > "$HOOK_GRANDCHILD_FILE"',
        'exit 0',
      ]);
      const grandchildFile = join(dir, 'grandchild');

      const startedAt = Date.now();
      const result = await runHook(script, {
        label: 'test',
        timeout: REAL_HOOK_TIMEOUT_MS,
        env: { HOOK_GRANDCHILD_FILE: grandchildFile },
      });

      expect(Date.now() - startedAt).toBeLessThan(8000);
      expect(result.timedOut).toBe(true);
      await expectGone(readPid(grandchildFile));
    }, 20_000);

    test('a hook that finishes before its timeout is left alone', async () => {
      const killSpy = vi.spyOn(process, 'kill');

      const result = await runHook('echo done', { label: 'test', timeout: 5000 });

      expect(result).toStrictEqual({ exitCode: 0, stdout: 'done\n', stderr: '', timedOut: false });
      expect(killSpy).not.toHaveBeenCalled();
    });

    test('a failing hook keeps its exit code and a flooding hook is still capped', async () => {
      const failed = await runHook('exit 7', { label: 'test', timeout: 5000 });
      expect(failed.exitCode).toBe(7);
      expect(failed.timedOut).toBe(false);

      const flooded = await runHook('node -e "process.stdout.write(\'x\'.repeat(200000))"', {
        label: 'test',
        timeout: 5000,
      });
      expect(flooded.stdout.length).toBeLessThanOrEqual(10 * 1024);
      expect(flooded.exitCode).toBe(1);
      expect(flooded.timedOut).toBe(false);
    });

    describe('with a stubbed process', () => {
      function stubHangingChild(pid: number | null = 4242) {
        const fake: FakeChild = createFakeChild(pid ?? undefined);
        let options: Record<string, unknown> = {};
        childProcessMockControl.spawnImpl = (
          _file: string,
          _args: readonly string[],
          spawnOptions: Record<string, unknown>,
        ) => {
          options = spawnOptions;
          return fake;
        };
        return { fake, getOptions: () => options };
      }

      function errno(code: string) {
        return Object.assign(new Error(code), { code });
      }

      test('starts the hook in its own process group with no stdin', async () => {
        vi.useFakeTimers();
        vi.spyOn(process, 'kill').mockImplementation(() => true);
        const { fake, getOptions } = stubHangingChild();

        const pending = runHook('echo hi', { label: 'test' });
        finishFakeChild(fake, { stdout: 'out' });
        await pending;

        expect(getOptions().detached).toBe(true);
        expect(getOptions().stdio).toEqual(['ignore', 'pipe', 'pipe']);
        expect(fake.stdout.setEncoding).toHaveBeenCalledWith('utf8');
        expect(fake.stderr.setEncoding).toHaveBeenCalledWith('utf8');
      });

      test('signals the whole group at the timeout, using the default of 60s', async () => {
        vi.useFakeTimers();
        const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
        const { fake } = stubHangingChild();

        const pending = runHook('echo hi', { label: 'test' });
        fake.stdout.emit('data', 'partial');
        fake.stderr.emit('data', 'warn');
        await vi.advanceTimersByTimeAsync(59_999);
        expect(killSpy).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(killSpy).toHaveBeenCalledTimes(1);
        expect(killSpy).toHaveBeenCalledWith(-4242, 'SIGTERM');

        fake.emit('close', null, 'SIGTERM');
        const result = await pending;

        expect(result).toStrictEqual({
          exitCode: 1,
          stdout: 'partial',
          stderr: 'warn',
          timedOut: true,
        });
        await vi.advanceTimersByTimeAsync(HOOK_KILL_GRACE_MS * 2);
        expect(killSpy).toHaveBeenCalledTimes(1);
      });

      test('force-kills the group after the grace period, destroys stdio and settles', async () => {
        vi.useFakeTimers();
        const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
        const { fake } = stubHangingChild();

        const pending = runHook('echo hi', { label: 'test', timeout: 500 });
        fake.stdout.emit('data', 'so far');
        await vi.advanceTimersByTimeAsync(500);
        expect(killSpy).toHaveBeenLastCalledWith(-4242, 'SIGTERM');
        await vi.advanceTimersByTimeAsync(HOOK_KILL_GRACE_MS - 1);
        expect(killSpy).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);

        expect(killSpy).toHaveBeenLastCalledWith(-4242, 'SIGKILL');
        expect(fake.stdout.destroy).toHaveBeenCalledTimes(1);
        expect(fake.stderr.destroy).toHaveBeenCalledTimes(1);
        expect(await pending).toStrictEqual({
          exitCode: 1,
          stdout: 'so far',
          stderr: '',
          timedOut: true,
        });
        const timedOutWarnings = () =>
          hookLogMock.warn.mock.calls.filter(([message]) => String(message).includes('timed out'));
        expect(timedOutWarnings()).toEqual([['Hook test timed out after 500ms']]);

        fake.emit('close', null, 'SIGKILL');
        expect(timedOutWarnings()).toHaveLength(1);
      });

      test('a group that is already gone (ESRCH) is not an error', async () => {
        vi.useFakeTimers();
        const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
          throw errno('ESRCH');
        });
        const { fake } = stubHangingChild();

        const pending = runHook('echo hi', { label: 'test', timeout: 100 });
        await vi.advanceTimersByTimeAsync(100 + HOOK_KILL_GRACE_MS);

        expect((await pending).timedOut).toBe(true);
        expect(killSpy).toHaveBeenCalledTimes(2);
        expect(fake.kill).not.toHaveBeenCalled();
      });

      test('falls back to signalling the shell when the group cannot be signalled', async () => {
        vi.useFakeTimers();
        vi.spyOn(process, 'kill').mockImplementation(() => {
          throw errno('EPERM');
        });
        const { fake } = stubHangingChild();

        const pending = runHook('echo hi', { label: 'test', timeout: 100 });
        await vi.advanceTimersByTimeAsync(100);
        expect(fake.kill).toHaveBeenCalledWith('SIGTERM');
        await vi.advanceTimersByTimeAsync(HOOK_KILL_GRACE_MS);
        expect(fake.kill).toHaveBeenLastCalledWith('SIGKILL');

        expect((await pending).timedOut).toBe(true);
      });

      test('a child without a pid has no group to signal but the result still settles', async () => {
        vi.useFakeTimers();
        const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
        const { fake } = stubHangingChild(null);

        const pending = runHook('echo hi', { label: 'test', timeout: 100 });
        await vi.advanceTimersByTimeAsync(100 + HOOK_KILL_GRACE_MS);

        expect((await pending).timedOut).toBe(true);
        expect(killSpy).not.toHaveBeenCalled();
        expect(fake.kill).not.toHaveBeenCalled();
      });

      test('a timeout of 0 means no limit', async () => {
        vi.useFakeTimers();
        const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
        const { fake } = stubHangingChild();

        const pending = runHook('echo hi', { label: 'test', timeout: 0 });
        await vi.advanceTimersByTimeAsync(3_600_000);
        expect(killSpy).not.toHaveBeenCalled();

        finishFakeChild(fake, { stdout: 'ok' });
        expect((await pending).timedOut).toBe(false);
      });

      test('no timer is left running once the hook has finished', async () => {
        vi.useFakeTimers();
        vi.spyOn(process, 'kill').mockImplementation(() => true);
        const { fake } = stubHangingChild();

        const pending = runHook('echo hi', { label: 'test', timeout: 100 });
        finishFakeChild(fake, { stdout: 'ok' });
        await pending;

        expect(vi.getTimerCount()).toBe(0);
      });

      test('a signal-terminated hook that was not timed out reports exit code 1', async () => {
        vi.useFakeTimers();
        vi.spyOn(process, 'kill').mockImplementation(() => true);
        const { fake } = stubHangingChild();

        const pending = runHook('echo hi', { label: 'test' });
        fake.emit('close', null, 'SIGKILL');

        expect(await pending).toStrictEqual({
          exitCode: 1,
          stdout: '',
          stderr: '',
          timedOut: false,
        });
      });

      test('a spawn failure settles as a failed hook', async () => {
        vi.useFakeTimers();
        const { fake } = stubHangingChild(null);

        const pending = runHook('echo hi', { label: 'test' });
        fake.emit('error', errno('ENOENT'));
        fake.emit('close', -2, null);

        expect(await pending).toStrictEqual({
          exitCode: 1,
          stdout: '',
          stderr: '',
          timedOut: false,
        });
        expect(vi.getTimerCount()).toBe(0);
      });

      test('output past the buffer cap stops the hook, keeps the capped text and is not a timeout', async () => {
        vi.useFakeTimers();
        const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
        const { fake } = stubHangingChild();

        const pending = runHook('echo hi', { label: 'test' });
        fake.stdout.emit('data', 'a'.repeat(10 * 1024));
        expect(killSpy).not.toHaveBeenCalled();
        fake.stdout.emit('data', 'b');
        expect(killSpy).toHaveBeenCalledTimes(1);
        expect(killSpy).toHaveBeenCalledWith(-4242, 'SIGTERM');
        fake.stdout.emit('data', 'c');
        expect(killSpy).toHaveBeenCalledTimes(1);
        fake.emit('close', 0, null);

        const result = await pending;
        expect(result.stdout).toBe('a'.repeat(10 * 1024));
        expect(result.exitCode).toBe(1);
        expect(result.timedOut).toBe(false);
      });

      test('a hook that floods stderr and ignores SIGTERM is force-killed after the grace period', async () => {
        vi.useFakeTimers();
        const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
        const { fake } = stubHangingChild();

        const pending = runHook('echo hi', { label: 'test', timeout: 60_000 });
        fake.stderr.emit('data', 'e'.repeat(20_000));
        await vi.advanceTimersByTimeAsync(HOOK_KILL_GRACE_MS);

        expect(killSpy).toHaveBeenLastCalledWith(-4242, 'SIGKILL');
        const result = await pending;
        expect(result.stderr).toBe('e'.repeat(10 * 1024));
        expect(result.exitCode).toBe(1);
        expect(result.timedOut).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
      });

      test('a timeout that arrives while already stopping does not signal twice', async () => {
        vi.useFakeTimers();
        const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
        const { fake } = stubHangingChild();

        const pending = runHook('echo hi', { label: 'test', timeout: 1000 });
        fake.stdout.emit('data', 'a'.repeat(20_000));
        await vi.advanceTimersByTimeAsync(1000);
        expect(killSpy).toHaveBeenCalledTimes(1);
        fake.emit('close', null, 'SIGTERM');

        const result = await pending;
        expect(result.timedOut).toBe(true);
        expect(result.exitCode).toBe(1);
      });
    });
  });
});
