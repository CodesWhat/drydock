import type { Container } from './container.js';
import { getContainerMaintenanceWindowWatcher } from './watcher-maintenance-window.js';

describe('getContainerMaintenanceWindowWatcher', () => {
  test('a container that names no watcher never reads the registry', () => {
    const watchers = { undefined: { configuration: {} }, '': { configuration: {} } };
    const container = { watcher: undefined } as unknown as Pick<Container, 'agent' | 'watcher'>;

    expect(getContainerMaintenanceWindowWatcher(container, watchers)).toBeUndefined();
  });
});
