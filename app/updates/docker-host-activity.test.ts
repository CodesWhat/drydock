import {
  dockerHostKey,
  getDockerHostActivity,
  tryAcquireDockerHostCleanup,
  withDockerHostUpdates,
} from './docker-host-activity.js';

describe('Docker host activity', () => {
  test('keeps local and agent-owned watchers separate', () => {
    expect(dockerHostKey('engine', '')).toBe(dockerHostKey('engine'));
    expect(dockerHostKey('engine', 'first')).not.toBe(dockerHostKey('engine', 'second'));
    expect(dockerHostKey('engine', 'first')).not.toBe(dockerHostKey('engine'));
  });

  test('lets queued updates acquire the host before a second cleanup', async () => {
    const engine = dockerHostKey('engine', 'agent');
    const independentEngine = dockerHostKey('engine', 'other-agent');
    const finishCleanup = tryAcquireDockerHostCleanup(engine)!;
    const update = vi.fn(async () => 'updated');
    const pending = withDockerHostUpdates([engine], update);
    try {
      expect(tryAcquireDockerHostCleanup(engine)).toBeUndefined();
      expect(getDockerHostActivity(engine)).toBe('cleanup');
      expect(update).not.toHaveBeenCalled();
      await expect(withDockerHostUpdates([independentEngine], update)).resolves.toBe('updated');
      expect(update).toHaveBeenCalledTimes(1);
    } finally {
      finishCleanup();
    }
    expect(getDockerHostActivity(engine)).toBe('update');
    expect(tryAcquireDockerHostCleanup(engine)).toBeUndefined();
    await expect(pending).resolves.toBe('updated');
    const finishSecondCleanup = tryAcquireDockerHostCleanup(engine)!;
    finishCleanup();
    expect(getDockerHostActivity(engine)).toBe('cleanup');
    finishSecondCleanup();
    expect(getDockerHostActivity(engine)).toBeUndefined();
  });

  test('allows parallel updates and holds all requested hosts until each update settles', async () => {
    const engine = dockerHostKey('engine');
    const otherEngine = dockerHostKey('another-engine');
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const error = new Error('Replacement failed');
    const a = withDockerHostUpdates([engine, engine], () => first.promise);
    const b = withDockerHostUpdates([engine, otherEngine], () => second.promise);
    try {
      expect(getDockerHostActivity(engine)).toBe('update');
      expect(tryAcquireDockerHostCleanup(engine)).toBeUndefined();
      expect(tryAcquireDockerHostCleanup(otherEngine)).toBeUndefined();
      first.resolve();
      await a;
      expect(tryAcquireDockerHostCleanup(engine)).toBeUndefined();
    } finally {
      second.reject(error);
      await expect(b).rejects.toBe(error);
    }
    expect(getDockerHostActivity(engine)).toBeUndefined();
    expect(getDockerHostActivity(otherEngine)).toBeUndefined();
  });
});
