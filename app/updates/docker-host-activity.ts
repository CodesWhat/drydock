interface HostActivity {
  updates: number;
  cleanup?: Promise<void>;
}

const activeHosts = new Map<string, HostActivity>();

export function dockerHostKey(watcher: string, agent?: string): string {
  return JSON.stringify([watcher, agent || '']);
}

function getOrCreateActivity(key: string): HostActivity {
  let activity = activeHosts.get(key);
  if (!activity) {
    activity = { updates: 0 };
    activeHosts.set(key, activity);
  }
  return activity;
}

function clearIdleHost(key: string, activity: HostActivity): void {
  if (activity.updates === 0 && !activity.cleanup) {
    activeHosts.delete(key);
  }
}

export function getDockerHostActivity(key: string): 'cleanup' | 'update' | undefined {
  const activity = activeHosts.get(key);
  if (activity) {
    return activity.cleanup ? 'cleanup' : 'update';
  }
  return undefined;
}

/** Cleanup skips a busy host. Updates already waiting for cleanup take priority over the next run. */
export function tryAcquireDockerHostCleanup(key: string): (() => void) | undefined {
  if (activeHosts.has(key)) {
    return undefined;
  }
  const activity = getOrCreateActivity(key);
  let resumeUpdates!: () => void;
  const promise = new Promise<void>((resolve) => {
    resumeUpdates = resolve;
  });
  activity.cleanup = promise;
  return () => {
    if (activity.cleanup === promise) {
      activity.cleanup = undefined;
      clearIdleHost(key, activity);
      resumeUpdates();
    }
  };
}

/** Hold shared reservations across a pull, replacement and rollback. */
export async function acquireDockerHostUpdates(keys: readonly string[]): Promise<() => void> {
  const hosts = Array.from(new Set(keys), (key) => {
    const activity = getOrCreateActivity(key);
    activity.updates++;
    return { key, activity };
  });
  const pendingCleanups = hosts.flatMap(({ activity }) =>
    activity.cleanup ? [activity.cleanup] : [],
  );
  await Promise.all(pendingCleanups);
  return () => {
    for (const { key, activity } of hosts) {
      activity.updates--;
      clearIdleHost(key, activity);
    }
    hosts.length = 0;
  };
}

export async function withDockerHostUpdates<T>(
  keys: readonly string[],
  run: () => Promise<T>,
): Promise<T> {
  const release = await acquireDockerHostUpdates(keys);
  try {
    return await run();
  } finally {
    release();
  }
}
