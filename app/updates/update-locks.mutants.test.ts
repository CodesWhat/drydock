import { beforeEach, describe, expect, test, vi } from 'vitest';

const { mockWarn } = vi.hoisted(() => ({ mockWarn: vi.fn() }));

vi.mock('../log/index.js', () => ({ default: { warn: mockWarn } }));

type Locks = typeof import('./update-locks.js');

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

describe('update lifecycle locking', () => {
  let locks: Locks;
  let started: string[];

  beforeEach(async () => {
    vi.resetModules();
    mockWarn.mockClear();
    locks = await import('./update-locks.js');
    started = [];
  });

  /** Start an update that records itself and holds its locks until its gate opens. */
  function hold(name: string, options?: Parameters<Locks['withContainerUpdateLocks']>[2]) {
    const release = gate();
    const done = locks.withContainerUpdateLocks(
      [name],
      async () => {
        started.push(name);
        await release.promise;
      },
      options as never,
    );
    return { done, finish: release.open };
  }

  const retain = (operationId: string) => ({
    exclusive: true,
    retainExclusiveOnResult: () => ({ operationId }),
  });

  test('a release that arrives before the exclusive update starts does not unlock its handoff', async () => {
    const self = hold('self', retain('op-self'));
    locks.releaseRetainedSelfUpdateLifecycle('op-self');
    self.finish();
    await self.done;

    const regular = hold('regular');
    await settle();
    expect(started).toEqual(['self']);

    locks.releaseRetainedSelfUpdateLifecycle('op-self');
    regular.finish();
    await regular.done;
    expect(started).toEqual(['self', 'regular']);
  });

  test('warns again when work queues behind a retained self-update, not behind a running one', async () => {
    const first = hold('self', { exclusive: true });
    const second = hold('queued');
    await settle();
    expect(mockWarn).not.toHaveBeenCalled();
    first.finish();
    second.finish();
    await Promise.all([first.done, second.done]);

    const retained = hold('retained', retain('op-retained'));
    retained.finish();
    await retained.done;
    expect(mockWarn).toHaveBeenCalledTimes(1);

    const blocked = hold('blocked');
    expect(mockWarn).toHaveBeenCalledTimes(2);
    locks.releaseRetainedSelfUpdateLifecycle('op-retained');
    blocked.finish();
    await blocked.done;
  });

  test('an exclusive update waits until the last running update has finished', async () => {
    const a = hold('a');
    const b = hold('b');
    const self = hold('self', { exclusive: true });
    await settle();

    a.finish();
    await a.done;
    await settle();
    expect(started).toEqual(['a', 'b']);

    b.finish();
    await b.done;
    await settle();
    expect(started).toEqual(['a', 'b', 'self']);
    self.finish();
    await self.done;
  });

  test('queued regular updates resume together, up to the next exclusive one', async () => {
    const self = hold('self', { exclusive: true });
    const a = hold('a');
    const b = hold('b');
    const selfAgain = hold('self-again', { exclusive: true });
    const c = hold('c');
    await settle();

    self.finish();
    await self.done;
    await settle();
    expect(started).toEqual(['self', 'a', 'b']);
    expect(locks.getUpdateLockSnapshot().lifecycle).toEqual({
      activeShared: 2,
      exclusiveActive: false,
      retainedExclusive: false,
      pending: 2,
    });

    b.finish();
    a.finish();
    await Promise.all([a.done, b.done]);
    await settle();
    expect(started).toEqual(['self', 'a', 'b', 'self-again']);

    selfAgain.finish();
    c.finish();
    await Promise.all([selfAgain.done, c.done]);
    expect(started).toEqual(['self', 'a', 'b', 'self-again', 'c']);
    expect(locks.getUpdateLockSnapshot().lifecycle).toBeUndefined();
  });

  test('the snapshot reports a lifecycle while only regular updates run', async () => {
    const a = hold('a');
    await settle();

    expect(locks.getUpdateLockSnapshot().lifecycle).toEqual({
      activeShared: 1,
      exclusiveActive: false,
      retainedExclusive: false,
      pending: 0,
    });
    a.finish();
    await a.done;
  });

  test('skipping the lifecycle gate still takes the keyed locks', async () => {
    const first = hold('web', { skipLifecycleGate: true });
    const release = gate();
    const second = locks.withContainerUpdateLocks(
      ['web'],
      async () => {
        started.push('second');
        await release.promise;
      },
      { skipLifecycleGate: true },
    );
    await settle();
    expect(started).toEqual(['web']);

    first.finish();
    release.open();
    await Promise.all([first.done, second]);
    expect(started).toEqual(['web', 'second']);
  });

  test('compose file lock keys are deduplicated and sorted', () => {
    expect(
      locks.buildComposeFileLockKeys({ name: 'web', watcher: 'local' }, [
        '/b.yml',
        '/a.yml',
        '/b.yml',
      ]),
    ).toEqual(['compose-file:local:/a.yml', 'compose-file:local:/b.yml']);
  });
});
