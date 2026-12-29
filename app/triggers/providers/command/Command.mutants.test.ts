import { createChildProcessCallbackMock } from '../../../test/notification-provider-mocks.js';

const childProcessMockControl = vi.hoisted(() => ({
  execFileImpl: null as null | ((...args: unknown[]) => unknown),
}));

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const execFile = (...args: unknown[]) => {
    if (childProcessMockControl.execFileImpl !== null) {
      return childProcessMockControl.execFileImpl(...args);
    }
    return (actual.execFile as (...callArgs: unknown[]) => unknown)(...args);
  };
  return {
    ...actual,
    execFile,
    default: { ...(actual as unknown as Record<string, unknown>), execFile },
  };
});

import Command, { resetShellExecutionWarningStateForTests } from './Command.js';

type ChildEnv = Record<string, string | undefined>;

const ALLOWLISTED_KEYS = [
  'HOME',
  'LANG',
  'LC_ALL',
  'PATH',
  'SHELL',
  'TEMP',
  'TMP',
  'TMPDIR',
  'TZ',
  'USER',
];

function captureChildEnv() {
  const captured: { env?: ChildEnv; args?: unknown; file?: unknown } = {};
  childProcessMockControl.execFileImpl = createChildProcessCallbackMock({
    onCall: (file, args, options) => {
      captured.file = file;
      captured.args = args;
      captured.env = (options as { env?: ChildEnv }).env;
    },
  });
  return captured;
}

async function registerCommand(configuration: Record<string, unknown> = {}) {
  const cmd = new Command();
  await cmd.register('trigger', 'command', 'test', { cmd: 'echo test', ...configuration });
  return cmd;
}

function securityWarnings(warnSpy: { mock: { calls: unknown[][] } }) {
  return warnSpy.mock.calls.filter(([message]) =>
    String(message).includes('Security: Command trigger executes DD_ACTION_COMMAND_* cmd'),
  );
}

beforeEach(() => {
  vi.restoreAllMocks();
  childProcessMockControl.execFileImpl = null;
  resetShellExecutionWarningStateForTests();
});

describe('shell execution warning state', () => {
  test('a freshly loaded module warns on its very first run', async () => {
    vi.resetModules();
    const { default: FreshCommand } = await import('./Command.js');
    childProcessMockControl.execFileImpl = createChildProcessCallbackMock();
    const cmd = new FreshCommand();
    await cmd.register('trigger', 'command', 'fresh', { cmd: 'echo test' });
    const warnSpy = vi.spyOn(cmd.log, 'warn');

    await cmd.trigger({ name: 'one' });

    expect(securityWarnings(warnSpy)).toHaveLength(1);
  });

  test('the test reset hook makes the next run warn again', async () => {
    childProcessMockControl.execFileImpl = createChildProcessCallbackMock();
    const cmd = await registerCommand();
    const warnSpy = vi.spyOn(cmd.log, 'warn');

    await cmd.trigger({ name: 'one' });
    await cmd.trigger({ name: 'two' });
    expect(securityWarnings(warnSpy)).toHaveLength(1);

    resetShellExecutionWarningStateForTests();
    await cmd.trigger({ name: 'three' });
    expect(securityWarnings(warnSpy)).toHaveLength(2);
  });
});

describe('container metadata reaches the child as env, never as shell text', () => {
  const metacharacters = ['`', '$', ';', '&', '|', '<', '>', '(', ')'];
  const argumentCharacters = [' ', '*', '?', '[', ']', '{', '}', '~', '\\', '"', "'"];
  const payloadKeys = ['container_json', 'containers_json', 'dd_title', 'dd_body'];

  test('the shell argv is exactly [-c, cmd] whatever the container carries', async () => {
    const captured = captureChildEnv();
    const cmd = await registerCommand({ cmd: 'deploy "$name"', shell: '/bin/sh' });

    await cmd.trigger({ name: '$(touch /tmp/pwned); `id` && rm -rf /', id: '1' });

    expect(captured.file).toBe('/bin/sh');
    expect(captured.args).toStrictEqual(['-c', 'deploy "$name"']);
  });

  test.each(metacharacters)('scrubs %s from every value, payload keys included', async (char) => {
    const captured = captureChildEnv();
    const cmd = await registerCommand();

    await cmd.runCommand({
      plain: `a${char}b`,
      container_json: `a${char}b`,
      containers_json: `a${char}b`,
      dd_title: `a${char}b`,
      dd_body: `a${char}b`,
    });

    expect(captured.env?.plain).toBe('a_b');
    for (const key of payloadKeys) {
      expect(captured.env?.[key]).toBe('a_b');
    }
  });

  test.each(argumentCharacters)(
    'scrubs %s from a scalar value but leaves payload keys alone',
    async (char) => {
      const captured = captureChildEnv();
      const cmd = await registerCommand();

      await cmd.runCommand({
        plain: `a${char}b`,
        container_json: `a${char}b`,
        containers_json: `a${char}b`,
        dd_title: `a${char}b`,
        dd_body: `a${char}b`,
      });

      expect(captured.env?.plain).toBe('a_b');
      for (const key of payloadKeys) {
        expect(captured.env?.[key]).toBe(`a${char}b`);
      }
    },
  );

  test('control characters are scrubbed from payload keys too', async () => {
    const captured = captureChildEnv();
    const cmd = await registerCommand();

    await cmd.runCommand({ dd_body: 'a\nb\x00c\x7fd' });

    expect(captured.env?.dd_body).toBe('a_b_c_d');
  });

  test('a leading dash is dropped from a scalar value and kept in a payload', async () => {
    const captured = captureChildEnv();
    const cmd = await registerCommand();

    await cmd.runCommand({ plain: '--flag', dd_title: '--flag' });

    expect(captured.env?.plain).toBe('flag');
    expect(captured.env?.dd_title).toBe('--flag');
  });

  test('a hostile container never makes a real shell run its metadata', async () => {
    childProcessMockControl.execFileImpl = null;
    // Exit 9 if any shell metacharacter survived into the value, 0 otherwise.
    const cmd = await registerCommand({
      cmd: "case \"$name$image_name\" in *'$'*|*'`'*|*';'*|*'('*|*'|'*) exit 9;; esac; exit 0",
    });

    await expect(
      cmd.trigger({
        id: '1',
        name: '$(echo pwned)`echo pwned`;echo pwned|cat',
        image: { name: '$(id)', tag: { value: '1' } },
      }),
    ).resolves.toBeUndefined();
  });
});

describe('child process environment', () => {
  const saved: Record<string, string | undefined> = {};
  const touched = [
    ...ALLOWLISTED_KEYS,
    'DRYDOCK_MUT_EXTRA',
    'DRYDOCK_MUT_UNSET',
    'DRYDOCK_MUT_OTHER',
  ];

  beforeEach(() => {
    for (const key of touched) {
      saved[key] = process.env[key];
    }
  });

  afterEach(() => {
    for (const key of touched) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  });

  test.each(ALLOWLISTED_KEYS)('inherits %s from the parent process', async (key) => {
    process.env[key] = `parent-${key}`;
    const captured = captureChildEnv();
    const cmd = await registerCommand();

    await cmd.runCommand({});

    expect(captured.env?.[key]).toBe(`parent-${key}`);
  });

  test('passes nothing but the allowlist, the configured keys and the container variables', async () => {
    process.env.DRYDOCK_MUT_OTHER = 'not-for-the-child';
    process.env.DRYDOCK_MUT_EXTRA = 'asked-for';
    const captured = captureChildEnv();
    const cmd = await registerCommand({ env: ['DRYDOCK_MUT_EXTRA'] });

    await cmd.runCommand({ name: 'web' });

    const allowed = new Set([...ALLOWLISTED_KEYS, 'DRYDOCK_MUT_EXTRA', 'name']);
    expect(Object.keys(captured.env ?? {}).filter((key) => !allowed.has(key))).toStrictEqual([]);
    expect(captured.env?.DRYDOCK_MUT_EXTRA).toBe('asked-for');
    expect(captured.env?.name).toBe('web');
  });

  test('leaves an unset allowlisted key out of the child env entirely', async () => {
    delete process.env.TZ;
    const captured = captureChildEnv();
    const cmd = await registerCommand();

    await cmd.runCommand({});

    expect(Object.hasOwn(captured.env ?? {}, 'TZ')).toBe(false);
  });

  test('leaves an unset configured key out of the child env entirely', async () => {
    delete process.env.DRYDOCK_MUT_UNSET;
    const captured = captureChildEnv();
    const cmd = await registerCommand({ env: ['DRYDOCK_MUT_UNSET'] });

    await cmd.runCommand({});

    expect(Object.hasOwn(captured.env ?? {}, 'DRYDOCK_MUT_UNSET')).toBe(false);
  });

  test('a configured key that only exists on the prototype is not passed on', async () => {
    const captured = captureChildEnv();
    const cmd = await registerCommand({ env: ['toString', 'constructor'] });

    await cmd.runCommand({});

    expect(Object.hasOwn(captured.env ?? {}, 'toString')).toBe(false);
    expect(Object.hasOwn(captured.env ?? {}, 'constructor')).toBe(false);
  });

  test('a container variable overrides an inherited key of the same name', async () => {
    process.env.USER = 'parent-user';
    const captured = captureChildEnv();
    const cmd = await registerCommand();

    await cmd.runCommand({ USER: 'container-user' });

    expect(captured.env?.USER).toBe('container-user');
  });
});

describe('env configuration parsing', () => {
  test('a comma-separated string is trimmed and empty entries dropped', async () => {
    const cmd = new Command();
    const result = cmd.validateConfiguration({ cmd: 'echo test', env: ' VAR1 , VAR2 ,, ,VAR3 ' });
    expect(result.env).toStrictEqual(['VAR1', 'VAR2', 'VAR3']);
  });
});

describe('real child process', () => {
  test('a non-zero exit is reported by code without echoing the command', async () => {
    childProcessMockControl.execFileImpl = null;
    const cmd = await registerCommand({ cmd: 'exit 7 # secret-marker' });

    const failure = await cmd.trigger({ name: 'web' }).catch((error: Error) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('Command execution failed (exit code 7)');
  });

  test('a command that outlives the timeout is killed and reported as timed out', async () => {
    childProcessMockControl.execFileImpl = null;
    const cmd = await registerCommand({ cmd: 'sleep 5', timeout: 100 });
    const startedAt = Date.now();

    const failure = await cmd.trigger({ name: 'web' }).catch((error: Error) => error);

    expect((failure as Error).message).toBe('Command execution failed (timed out)');
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });

  test('output past the buffer limit is reported as an exceeded output limit, not a timeout', async () => {
    childProcessMockControl.execFileImpl = null;
    const cmd = await registerCommand({ cmd: 'head -c 2000000 /dev/zero | tr "\\0" a' });

    const failure = await cmd.trigger({ name: 'web' }).catch((error: Error) => error);

    expect((failure as Error).message).toBe('Command execution failed (output limit exceeded)');
  });
});
