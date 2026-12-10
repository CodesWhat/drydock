import fs from 'node:fs/promises';
import ComposeFileLockManager from './ComposeFileLockManager.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    default: {
      ...actual.default,
      writeFile: vi.fn().mockResolvedValue(undefined),
      unlink: vi.fn().mockResolvedValue(undefined),
      stat: vi.fn().mockResolvedValue({ mtimeMs: Date.now() }),
    },
    writeFile: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined),
    stat: vi.fn().mockResolvedValue({ mtimeMs: Date.now() }),
  };
});

function createGate() {
  let open: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

describe('ComposeFileLockManager re-entry scoping', () => {
  beforeEach(() => {
    vi.mocked(fs.writeFile).mockClear();
    vi.mocked(fs.unlink).mockClear();
  });

  test('an unrelated concurrent caller on the same manager waits for the lock holder', async () => {
    const manager = new ComposeFileLockManager({ getLog: () => ({ warn: vi.fn() }) });
    const filePath = '/opt/drydock/test/reentry-concurrent.yml';
    const events: string[] = [];
    const gate = createGate();
    const opAStarted = createGate();

    const opA = manager.withComposeFileLock(filePath, async () => {
      events.push('A:start');
      opAStarted.open();
      await gate.promise;
      events.push('A:end');
      return 'a';
    });
    await opAStarted.promise;

    const opC = manager.withComposeFileLock(filePath, async () => {
      events.push('C:start');
      events.push('C:end');
      return 'c';
    });

    // Give opC every chance to (wrongly) run ahead of the lock holder.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual(['A:start']);

    gate.open();
    await expect(opA).resolves.toBe('a');
    await expect(opC).resolves.toBe('c');
    expect(events).toEqual(['A:start', 'A:end', 'C:start', 'C:end']);
    expect(manager._composeFileLocksHeld.has(filePath)).toBe(false);
  });

  test('a nested call for the same file inside the holder runs straight away', async () => {
    const manager = new ComposeFileLockManager({ getLog: () => ({ warn: vi.fn() }) });
    const filePath = '/opt/drydock/test/reentry-nested-same.yml';
    const nested = vi.fn(async () => 'nested');

    const result = await manager.withComposeFileLock(filePath, async (resolvedFilePath) => {
      const nestedResult = await manager.withComposeFileLock(resolvedFilePath, nested);
      // A second level of nesting, after an await, is still re-entrant.
      await Promise.resolve();
      const deeper = await manager.withComposeFileLock(resolvedFilePath, async () =>
        manager.withComposeFileLock(resolvedFilePath, async () => 'deeper'),
      );
      return [nestedResult, deeper];
    });

    expect(result).toEqual(['nested', 'deeper']);
    expect(nested).toHaveBeenCalledWith(filePath);
    expect(fs.writeFile).toHaveBeenCalledTimes(1);
    expect(manager._composeFileLocksHeld.has(filePath)).toBe(false);
  });

  test('a nested call for a different file takes that file lock normally', async () => {
    const manager = new ComposeFileLockManager({ getLog: () => ({ warn: vi.fn() }) });
    const fileA = '/opt/drydock/test/reentry-file-a.yml';
    const fileB = '/opt/drydock/test/reentry-file-b.yml';
    const heldDuringNested: boolean[] = [];

    await manager.withComposeFileLock(fileA, async () => {
      await manager.withComposeFileLock(fileB, async () => {
        heldDuringNested.push(
          manager._composeFileLocksHeld.has(fileA),
          manager._composeFileLocksHeld.has(fileB),
        );
      });
      // B's lock is released, A's is still held.
      expect(manager._composeFileLocksHeld.has(fileB)).toBe(false);
      expect(manager._composeFileLocksHeld.has(fileA)).toBe(true);
    });

    expect(heldDuringNested).toEqual([true, true]);
    expect(fs.writeFile).toHaveBeenCalledTimes(2);
    expect(fs.writeFile).toHaveBeenCalledWith(`${fileA}.drydock.lock`, expect.any(String), {
      flag: 'wx',
    });
    expect(fs.writeFile).toHaveBeenCalledWith(`${fileB}.drydock.lock`, expect.any(String), {
      flag: 'wx',
    });
  });

  test('a concurrent caller during a nested different-file lock still queues on the outer file', async () => {
    const manager = new ComposeFileLockManager({ getLog: () => ({ warn: vi.fn() }) });
    const fileA = '/opt/drydock/test/reentry-mix-a.yml';
    const fileB = '/opt/drydock/test/reentry-mix-b.yml';
    const events: string[] = [];
    const gate = createGate();
    const nestedStarted = createGate();

    const outer = manager.withComposeFileLock(fileA, async () => {
      await manager.withComposeFileLock(fileB, async () => {
        events.push('outer:nested');
        nestedStarted.open();
        await gate.promise;
      });
      events.push('outer:end');
    });
    await nestedStarted.promise;

    const other = manager.withComposeFileLock(fileA, async () => {
      events.push('other:A');
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual(['outer:nested']);

    gate.open();
    await Promise.all([outer, other]);
    expect(events).toEqual(['outer:nested', 'outer:end', 'other:A']);
  });
});
