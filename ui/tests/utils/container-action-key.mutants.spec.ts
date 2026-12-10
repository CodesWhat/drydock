import {
  buildContainerIdentityKey,
  getContainerActionIdentityKey,
} from '@/utils/container-action-key';

describe('container-action-key mutants', () => {
  it('builds an empty agent segment when the container has no agent', () => {
    expect(buildContainerIdentityKey({ watcher: 'local', name: 'web' })).toBe('::local::web');
    expect(getContainerActionIdentityKey({ watcher: 'local', name: 'web' })).toBe('::local::web');
  });

  it('keeps the agent segment when one is set', () => {
    expect(buildContainerIdentityKey({ agent: 'edge', watcher: 'local', name: 'web' })).toBe(
      'edge::local::web',
    );
  });
});
