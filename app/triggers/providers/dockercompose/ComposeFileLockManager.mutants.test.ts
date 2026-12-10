import { EventEmitter } from 'node:events';
import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import ComposeFileLockManager from './ComposeFileLockManager.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, watch: vi.fn() };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const writeFile = vi.fn();
  const unlink = vi.fn();
  const stat = vi.fn();
  return {
    ...actual,
    default: { ...actual.default, writeFile, unlink, stat },
    writeFile,
    unlink,
    stat,
  };
});

const FILE = '/opt/drydock/test/compose.yml';
const LOCK = `${FILE}.drydock.lock`;

function errno(code: string) {
  return Object.assign(new Error(code), { code });
}

function queueMap() {
  return (ComposeFileLockManager as unknown as { composeFileLockQueue: Map<string, Promise<void>> })
    .composeFileLockQueue;
}

async function flush(times = 20) {
  for (let i = 0; i < times; i++) {
    await Promise.resolve();
  }
}

beforeEach(() => {
  vi.mocked(fs.writeFile).mockReset().mockResolvedValue(undefined);
  vi.mocked(fs.unlink).mockReset().mockResolvedValue(undefined);
  vi.mocked(fs.stat)
    .mockReset()
    .mockResolvedValue({ mtimeMs: Date.now() } as never);
  vi.mocked(watch).mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('lock file contents', () => {
  test('writes pid and timestamp exclusively', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-14T12:00:00.000Z'));
    const manager = new ComposeFileLockManager();
    await manager.withComposeFileLock(FILE, async () => 'ok');
    expect(fs.writeFile).toHaveBeenCalledWith(
      LOCK,
      `${process.pid}:${Date.parse('2026-03-14T12:00:00.000Z')}\n`,
      { flag: 'wx' },
    );
  });
});

describe('path validation', () => {
  test('labels path errors as compose file paths', async () => {
    const manager = new ComposeFileLockManager();
    await expect(manager.withComposeFileLock('   ', async () => 'x')).rejects.toThrow(
      'Compose file path cannot be empty',
    );
    expect(fs.writeFile).not.toHaveBeenCalled();
  });
});

describe('error code detection', () => {
  test.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'EEXIST'],
  ])('rethrows %s from lock creation unchanged', async (_label, thrown) => {
    vi.mocked(fs.writeFile).mockRejectedValueOnce(thrown);
    const manager = new ComposeFileLockManager();
    await expect(manager.withComposeFileLock(FILE, async () => 'x')).rejects.toBe(thrown);
    expect(manager._composeFileLocksHeld.size).toBe(0);
  });

  test('a function carrying an EEXIST code is not treated as a busy lock', async () => {
    const thrown = Object.assign(() => {}, { code: 'EEXIST' });
    vi.mocked(fs.writeFile).mockRejectedValueOnce(thrown);
    const manager = new ComposeFileLockManager();
    await expect(manager.withComposeFileLock(FILE, async () => 'x')).rejects.toBe(thrown);
    expect(fs.stat).not.toHaveBeenCalled();
  });

  test('a non-EEXIST failure is rethrown without waiting', async () => {
    const failure = errno('EACCES');
    vi.mocked(fs.writeFile).mockRejectedValueOnce(failure);
    const manager = new ComposeFileLockManager();
    await expect(manager.withComposeFileLock(FILE, async () => 'x')).rejects.toBe(failure);
    expect(watch).not.toHaveBeenCalled();
  });

  test('unlink treats a function carrying ENOENT as a real failure and warns', async () => {
    const thrown = Object.assign(() => {}, { code: 'ENOENT' });
    vi.mocked(fs.unlink).mockRejectedValueOnce(thrown);
    const warn = vi.fn();
    const manager = new ComposeFileLockManager({ getLog: () => ({ warn }) });
    await manager.withComposeFileLock(FILE, async () => 'x');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('unlink treats a null rejection as a real failure and warns', async () => {
    vi.mocked(fs.unlink).mockRejectedValueOnce(null);
    const warn = vi.fn();
    const manager = new ComposeFileLockManager({ getLog: () => ({ warn }) });
    await expect(manager.withComposeFileLock(FILE, async () => 'x')).resolves.toBe('x');
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('release', () => {
  test('a missing lock file on release is silent', async () => {
    vi.mocked(fs.unlink).mockRejectedValueOnce(errno('ENOENT'));
    const warn = vi.fn();
    const manager = new ComposeFileLockManager({ getLog: () => ({ warn }) });
    await manager.withComposeFileLock(FILE, async () => 'x');
    expect(warn).not.toHaveBeenCalled();
  });

  test('another unlink failure warns with the path and the reason', async () => {
    vi.mocked(fs.unlink).mockRejectedValueOnce(new Error('disk on fire'));
    const warn = vi.fn();
    const manager = new ComposeFileLockManager({ getLog: () => ({ warn }) });
    await manager.withComposeFileLock(FILE, async () => 'x');
    expect(warn).toHaveBeenCalledWith(`Could not remove compose file lock ${LOCK} (disk on fire)`);
  });

  test.each([
    ['no logger option', undefined],
    ['a logger getter returning undefined', () => undefined],
    ['a logger without warn', () => ({})],
  ])('an unlink failure with %s does not break the operation', async (_label, getLog) => {
    vi.mocked(fs.unlink).mockRejectedValueOnce(new Error('disk on fire'));
    const manager = new ComposeFileLockManager(getLog ? { getLog: getLog as never } : undefined);
    await expect(manager.withComposeFileLock(FILE, async () => 'done')).resolves.toBe('done');
  });

  test('the lock file is removed and the lock released when the operation throws', async () => {
    const manager = new ComposeFileLockManager();
    const failure = new Error('operation failed');
    await expect(
      manager.withComposeFileLock(FILE, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(fs.unlink).toHaveBeenCalledWith(LOCK);
    expect(manager._composeFileLocksHeld.has(FILE)).toBe(false);
    expect(queueMap().has(FILE)).toBe(false);
    await expect(manager.withComposeFileLock(FILE, async () => 'again')).resolves.toBe('again');
  });

  test('the lock is held while the operation runs', async () => {
    const manager = new ComposeFileLockManager();
    let heldDuring = false;
    await manager.withComposeFileLock(FILE, async () => {
      heldDuring = manager._composeFileLocksHeld.has(FILE);
    });
    expect(heldDuring).toBe(true);
    expect(manager._composeFileLocksHeld.has(FILE)).toBe(false);
  });
});

describe('queue ordering', () => {
  test('operations on one file run strictly one after another, in arrival order', async () => {
    const events: string[] = [];
    const gates: Array<() => void> = [];
    const run = (name: string) =>
      new ComposeFileLockManager().withComposeFileLock(FILE, async () => {
        events.push(`start:${name}`);
        await new Promise<void>((resolve) => gates.push(resolve));
        events.push(`end:${name}`);
        return name;
      });

    const first = run('a');
    const second = run('b');
    await flush();
    expect(events).toEqual(['start:a']);

    // A third arrival after the first finished must still wait for the second.
    gates[0]();
    await flush();
    expect(events).toEqual(['start:a', 'end:a', 'start:b']);
    const third = run('c');
    await flush();
    expect(events).toEqual(['start:a', 'end:a', 'start:b']);

    gates[1]();
    await flush();
    expect(events).toEqual(['start:a', 'end:a', 'start:b', 'end:b', 'start:c']);
    gates[2]();
    await expect(Promise.all([first, second, third])).resolves.toEqual(['a', 'b', 'c']);
    expect(queueMap().has(FILE)).toBe(false);
  });

  test('the queue entry survives until the last queued operation finishes', async () => {
    const gates: Array<() => void> = [];
    const run = () =>
      new ComposeFileLockManager().withComposeFileLock(
        FILE,
        () => new Promise<void>((resolve) => gates.push(resolve)),
      );
    const first = run();
    const second = run();
    await flush();
    gates[0]();
    await flush();
    expect(queueMap().has(FILE)).toBe(true);
    gates[1]();
    await Promise.all([first, second]);
    expect(queueMap().has(FILE)).toBe(false);
  });

  test('a failed operation does not block the one queued behind it', async () => {
    const first = new ComposeFileLockManager().withComposeFileLock(FILE, async () => {
      throw new Error('first failed');
    });
    const second = new ComposeFileLockManager().withComposeFileLock(FILE, async () => 'second');
    await expect(first).rejects.toThrow('first failed');
    await expect(second).resolves.toBe('second');
  });

  test('different files do not wait for each other', async () => {
    const manager = new ComposeFileLockManager();
    let release: () => void = () => {};
    const blocked = manager.withComposeFileLock(
      FILE,
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    await flush();
    await expect(
      manager.withComposeFileLock('/opt/drydock/other/compose.yml', async () => 'other'),
    ).resolves.toBe('other');
    release();
    await blocked;
  });
});

describe('lock acquisition', () => {
  test('waits for a lock change after EEXIST and then acquires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-14T12:00:00.000Z'));
    vi.mocked(fs.writeFile).mockRejectedValueOnce(errno('EEXIST'));
    const manager = new ComposeFileLockManager();
    const wait = vi.spyOn(manager, 'waitForComposeFileLockChange').mockResolvedValue(true);
    await expect(manager.withComposeFileLock(FILE, async () => 'ok')).resolves.toBe('ok');
    expect(wait).toHaveBeenCalledTimes(1);
    expect(wait).toHaveBeenCalledWith(LOCK, 10_000);
    expect(fs.writeFile).toHaveBeenCalledTimes(2);
  });

  test('times out exactly when the remaining wait reaches zero', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-14T12:00:00.000Z'));
    vi.mocked(fs.writeFile).mockRejectedValue(errno('EEXIST'));
    vi.mocked(fs.stat).mockImplementation(async () => ({ mtimeMs: Date.now() }) as never);
    const manager = new ComposeFileLockManager();
    let calls = 0;
    const wait = vi.spyOn(manager, 'waitForComposeFileLockChange').mockImplementation(async () => {
      calls += 1;
      vi.setSystemTime(Date.now() + (calls === 1 ? 10_000 : 1));
      return false;
    });
    await expect(manager.withComposeFileLock(FILE, async () => 'x')).rejects.toThrow(
      `Timed out waiting for compose file lock ${LOCK}`,
    );
    expect(wait).toHaveBeenCalledTimes(1);
    expect(manager._composeFileLocksHeld.size).toBe(0);
    expect(queueMap().has(FILE)).toBe(false);
  });

  test('keeps waiting while time remains', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-14T12:00:00.000Z'));
    vi.mocked(fs.writeFile)
      .mockRejectedValueOnce(errno('EEXIST'))
      .mockRejectedValueOnce(errno('EEXIST'));
    vi.mocked(fs.stat).mockImplementation(async () => ({ mtimeMs: Date.now() }) as never);
    const manager = new ComposeFileLockManager();
    const wait = vi.spyOn(manager, 'waitForComposeFileLockChange').mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 9_999);
      return false;
    });
    await expect(manager.withComposeFileLock(FILE, async () => 'ok')).resolves.toBe('ok');
    expect(wait).toHaveBeenCalledTimes(2);
    expect(wait.mock.calls[0][1]).toBe(10_000);
    expect(wait.mock.calls[1][1]).toBe(1);
  });

  test('retries immediately after clearing a stale lock', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-14T12:00:00.000Z'));
    vi.mocked(fs.writeFile).mockRejectedValueOnce(errno('EEXIST'));
    vi.mocked(fs.stat).mockResolvedValue({ mtimeMs: Date.now() - 200_000 } as never);
    const warn = vi.fn();
    const manager = new ComposeFileLockManager({ getLog: () => ({ warn }) });
    const wait = vi.spyOn(manager, 'waitForComposeFileLockChange');
    await expect(manager.withComposeFileLock(FILE, async () => 'ok')).resolves.toBe('ok');
    expect(wait).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(`Removed stale compose file lock ${LOCK}`);
  });
});

describe('maybeReleaseStaleComposeFileLock', () => {
  test('a lock exactly at the stale threshold is still live', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-14T12:00:00.000Z'));
    vi.mocked(fs.stat).mockResolvedValue({ mtimeMs: Date.now() - 120_000 } as never);
    const manager = new ComposeFileLockManager();
    await expect(manager.maybeReleaseStaleComposeFileLock(LOCK)).resolves.toBe(false);
    expect(fs.unlink).not.toHaveBeenCalled();
  });

  test('a lock one millisecond past the threshold is removed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-14T12:00:00.000Z'));
    vi.mocked(fs.stat).mockResolvedValue({ mtimeMs: Date.now() - 120_001 } as never);
    const manager = new ComposeFileLockManager();
    await expect(manager.maybeReleaseStaleComposeFileLock(LOCK)).resolves.toBe(true);
    expect(fs.unlink).toHaveBeenCalledWith(LOCK);
  });

  test('a lock that vanished counts as released', async () => {
    vi.mocked(fs.stat).mockRejectedValue(errno('ENOENT'));
    const warn = vi.fn();
    const manager = new ComposeFileLockManager({ getLog: () => ({ warn }) });
    await expect(manager.maybeReleaseStaleComposeFileLock(LOCK)).resolves.toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  test('other stat failures warn and leave the lock alone', async () => {
    vi.mocked(fs.stat).mockRejectedValue(new Error('io error'));
    const warn = vi.fn();
    const manager = new ComposeFileLockManager({ getLog: () => ({ warn }) });
    await expect(manager.maybeReleaseStaleComposeFileLock(LOCK)).resolves.toBe(false);
    expect(warn).toHaveBeenCalledWith(`Could not inspect compose file lock ${LOCK} (io error)`);
  });

  test('a failed stale unlink warns and reports the lock as still held', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-14T12:00:00.000Z'));
    vi.mocked(fs.stat).mockResolvedValue({ mtimeMs: Date.now() - 500_000 } as never);
    vi.mocked(fs.unlink).mockRejectedValue(new Error('busy'));
    const warn = vi.fn();
    const manager = new ComposeFileLockManager({ getLog: () => ({ warn }) });
    await expect(manager.maybeReleaseStaleComposeFileLock(LOCK)).resolves.toBe(false);
    expect(warn).toHaveBeenCalledWith(`Could not inspect compose file lock ${LOCK} (busy)`);
  });
});

describe('waitForComposeFileLockChange', () => {
  function fakeWatcher() {
    const emitter = new EventEmitter() as EventEmitter & { close: ReturnType<typeof vi.fn> };
    emitter.close = vi.fn();
    let listener: (type: string, name: string | Buffer | null | undefined) => void = () => {};
    vi.mocked(watch).mockImplementation(((_dir: string, cb: typeof listener) => {
      listener = cb;
      return emitter;
    }) as never);
    return {
      emitter,
      fire: (name: string | Buffer | null | undefined) => listener('change', name),
    };
  }

  async function settledState(promise: Promise<boolean>) {
    let state: boolean | 'pending' = 'pending';
    void promise.then((value) => {
      state = value;
    });
    await flush();
    return state;
  }

  test('returns false immediately without watching when there is no time left', async () => {
    const manager = new ComposeFileLockManager();
    await expect(manager.waitForComposeFileLockChange(LOCK, 0)).resolves.toBe(false);
    await expect(manager.waitForComposeFileLockChange(LOCK, -5)).resolves.toBe(false);
    expect(watch).not.toHaveBeenCalled();
  });

  test('watches the lock directory', async () => {
    vi.useFakeTimers();
    fakeWatcher();
    const manager = new ComposeFileLockManager();
    const pending = manager.waitForComposeFileLockChange(LOCK, 50);
    expect(watch).toHaveBeenCalledWith('/opt/drydock/test', expect.any(Function));
    await vi.advanceTimersByTimeAsync(50);
    await expect(pending).resolves.toBe(false);
  });

  test('resolves true and closes the watcher when the lock file changes', async () => {
    vi.useFakeTimers();
    const { emitter, fire } = fakeWatcher();
    const manager = new ComposeFileLockManager();
    const pending = manager.waitForComposeFileLockChange(LOCK, 1_000);
    fire('compose.yml.drydock.lock');
    await expect(pending).resolves.toBe(true);
    expect(emitter.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('a buffer file name is compared by its text', async () => {
    vi.useFakeTimers();
    const { fire } = fakeWatcher();
    const manager = new ComposeFileLockManager();
    const pending = manager.waitForComposeFileLockChange(LOCK, 1_000);
    fire(Buffer.from('compose.yml.drydock.lock'));
    await expect(pending).resolves.toBe(true);
  });

  test('changes to other files are ignored', async () => {
    vi.useFakeTimers();
    const { fire, emitter } = fakeWatcher();
    const manager = new ComposeFileLockManager();
    const pending = manager.waitForComposeFileLockChange(LOCK, 1_000);
    fire('other.yml');
    fire(Buffer.from('other.yml'));
    expect(await settledState(pending)).toBe('pending');
    expect(emitter.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toBe(false);
    expect(emitter.close).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['null', null],
    ['undefined', undefined],
  ])('an event without a file name (%s) counts as a change', async (_label, name) => {
    vi.useFakeTimers();
    const { fire } = fakeWatcher();
    const manager = new ComposeFileLockManager();
    const pending = manager.waitForComposeFileLockChange(LOCK, 1_000);
    fire(name);
    await expect(pending).resolves.toBe(true);
  });

  test('a watcher error counts as a change', async () => {
    vi.useFakeTimers();
    const { emitter } = fakeWatcher();
    const manager = new ComposeFileLockManager();
    const pending = manager.waitForComposeFileLockChange(LOCK, 1_000);
    emitter.emit('error', new Error('watch failed'));
    await expect(pending).resolves.toBe(true);
  });

  test('falls back to the timeout when the watcher cannot be created', async () => {
    vi.useFakeTimers();
    vi.mocked(watch).mockImplementation(() => {
      throw new Error('EMFILE');
    });
    const manager = new ComposeFileLockManager();
    const pending = manager.waitForComposeFileLockChange(LOCK, 200);
    await vi.advanceTimersByTimeAsync(200);
    await expect(pending).resolves.toBe(false);
  });

  test('settles only once', async () => {
    vi.useFakeTimers();
    const { fire, emitter } = fakeWatcher();
    const manager = new ComposeFileLockManager();
    const pending = manager.waitForComposeFileLockChange(LOCK, 100);
    fire('compose.yml.drydock.lock');
    fire('compose.yml.drydock.lock');
    await vi.advanceTimersByTimeAsync(200);
    await expect(pending).resolves.toBe(true);
    expect(emitter.close).toHaveBeenCalledTimes(1);
  });
});
