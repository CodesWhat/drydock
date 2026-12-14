import { findWatcherDockerApi } from './watcher-docker-api.js';

type Api = { getImage: () => unknown; getContainer: () => unknown };
const METHODS = ['getImage', 'getContainer'] as const;

describe('findWatcherDockerApi', () => {
  test('returns the docker api of the local watcher', () => {
    const dockerApi = { getImage: vi.fn(), getContainer: vi.fn() };
    expect(
      findWatcherDockerApi<Api>({ 'docker.local': { dockerApi } }, 'local', undefined, METHODS),
    ).toBe(dockerApi);
  });

  test('looks an agent watcher up under its agent id', () => {
    const dockerApi = { getImage: vi.fn(), getContainer: vi.fn() };
    const watchers = { 'docker.local': {}, 'edge.docker.local': { dockerApi } };
    expect(findWatcherDockerApi<Api>(watchers, 'local', 'edge', METHODS)).toBe(dockerApi);
    expect(findWatcherDockerApi<Api>(watchers, 'local', undefined, METHODS)).toBeUndefined();
  });

  test.each([
    ['no watcher', {}],
    ['a null watcher', { 'docker.local': null }],
    ['a non-object watcher', { 'docker.local': 'watcher' }],
    ['a watcher without a docker api', { 'docker.local': {} }],
    ['a null docker api', { 'docker.local': { dockerApi: null } }],
    ['a docker api missing a method', { 'docker.local': { dockerApi: { getImage: vi.fn() } } }],
    [
      'a docker api method that is not a function',
      { 'docker.local': { dockerApi: { getImage: vi.fn(), getContainer: 'nope' } } },
    ],
  ])('returns undefined for %s', (_label, watchers) => {
    expect(findWatcherDockerApi<Api>(watchers, 'local', undefined, METHODS)).toBeUndefined();
  });

  test('only requires the methods it is asked for', () => {
    const dockerApi = { getImage: vi.fn() };
    expect(
      findWatcherDockerApi<{ getImage: () => unknown }>(
        { 'docker.local': { dockerApi } },
        'local',
        undefined,
        ['getImage'],
      ),
    ).toBe(dockerApi);
  });
});
