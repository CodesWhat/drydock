import type { Container } from '../../model/container.js';
import { createNotificationContainerLookup } from './trigger-current-container.js';

function make(fields: Record<string, unknown>): Container {
  return fields as unknown as Container;
}

function compose(project: string, service = 'api') {
  return {
    'com.docker.compose.project': project,
    'com.docker.compose.service': service,
  };
}

describe('createNotificationContainerLookup mutants', () => {
  test('containers without an id are not matched to each other by id', () => {
    const current = make({ identityKey: 'current-only' });
    const queued = make({ identityKey: 'queued-only' });
    expect(createNotificationContainerLookup([current])(queued)).toBeUndefined();
  });

  test('an empty persisted identity key is not an index key', () => {
    const current = make({ id: 'new', identityKey: '' });
    const queued = make({ id: 'old' });
    expect(createNotificationContainerLookup([current])(queued)).toBeUndefined();
  });

  test('a name without a watcher never forms a scoped name key', () => {
    const current = make({ id: 'new', name: 'api' });
    const queued = make({ id: 'old', name: 'api' });
    expect(createNotificationContainerLookup([current])(queued)).toBeUndefined();
  });

  test('a watcher without a name never forms a scoped name key', () => {
    const current = make({ id: 'new', watcher: 'local' });
    const queued = make({ id: 'old', watcher: 'local' });
    expect(createNotificationContainerLookup([current])(queued)).toBeUndefined();
  });

  test('the same name and watcher on different agents are different containers', () => {
    const current = make({
      id: 'new',
      name: 'api',
      watcher: 'local',
      agent: 'edge-a',
      labels: compose('new-project'),
    });
    const queued = make({
      id: 'old',
      name: 'api',
      watcher: 'local',
      agent: 'edge-b',
      labels: compose('old-project'),
    });
    expect(createNotificationContainerLookup([current])(queued)).toBeUndefined();
  });

  test('an empty agent and an absent agent are the same scope for the name fallback', () => {
    const current = make({
      id: 'new',
      name: 'api',
      watcher: 'local',
      agent: '',
      labels: compose('new-project'),
    });
    const queued = make({
      id: 'old',
      name: 'api',
      watcher: 'local',
      labels: compose('old-project'),
    });
    expect(createNotificationContainerLookup([current])(queued)).toBe(current);
  });

  test('the scoped name key separates fields that would collide when concatenated', () => {
    const current = make({
      id: 'new',
      name: 'b-c',
      watcher: 'a',
      labels: compose('p1', 'x'),
    });
    const queued = make({
      id: 'old',
      name: 'c',
      watcher: 'a-b',
      labels: compose('p2', 'y'),
    });
    expect(createNotificationContainerLookup([current])(queued)).toBeUndefined();
  });
});
