import { EventEmitter } from 'node:events';
import { vi } from 'vitest';

type FakeStream = EventEmitter & {
  setEncoding: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
};

export type FakeChild = EventEmitter & {
  pid: number | undefined;
  stdout: FakeStream;
  stderr: FakeStream;
  kill: ReturnType<typeof vi.fn>;
};

type LegacyExecFileImpl = (
  file: string,
  args: readonly string[],
  options: Record<string, unknown>,
  callback: (
    error: (Error & { code?: unknown }) | null,
    stdout?: unknown,
    stderr?: unknown,
  ) => void,
) => unknown;

function createFakeStream(): FakeStream {
  return Object.assign(new EventEmitter(), { setEncoding: vi.fn(), destroy: vi.fn() });
}

export function createFakeChild(pid: number | undefined = undefined): FakeChild {
  return Object.assign(new EventEmitter(), {
    pid,
    stdout: createFakeStream(),
    stderr: createFakeStream(),
    kill: vi.fn(),
  });
}

export function finishFakeChild(
  child: FakeChild,
  { stdout = '', stderr = '', code = 0 }: { stdout?: string; stderr?: string; code?: number } = {},
) {
  if (stdout) {
    child.stdout.emit('data', stdout);
  }
  if (stderr) {
    child.stderr.emit('data', stderr);
  }
  child.emit('close', code, null);
}

/**
 * Lets a stub written as `(file, args, options, callback)` stand in for
 * `spawn`. The callback's error code becomes the close code, and the events
 * fire after the runner has attached its listeners.
 */
export function bridgeLegacyStub(impl: LegacyExecFileImpl) {
  return (file: string, args: readonly string[], options: Record<string, unknown>) => {
    const child = createFakeChild();
    impl(file, args, options, (error, stdout, stderr) => {
      queueMicrotask(() =>
        finishFakeChild(child, {
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
          code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        }),
      );
    });
    return child;
  };
}
