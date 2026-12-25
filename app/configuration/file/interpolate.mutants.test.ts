import { interpolateConfigTree } from './interpolate.js';

// Pins marker handling and absent roots that Stryker flagged as unverified.

describe('interpolateConfigTree survivors', () => {
  test('a _file marker does not change how the keys beside it are interpolated', () => {
    const result = interpolateConfigTree(
      {
        watcher: {
          local: { _file: '${SECRET_PATH}', cron: '${CRON}', nested: { tz: '${TZ_NAME}' } },
        },
      },
      { SECRET_PATH: '/run/secrets/x', CRON: '0 1 * * *', TZ_NAME: 'UTC' },
    );

    expect(result.tree).toEqual({
      watcher: {
        local: { _file: '/run/secrets/x', cron: '0 1 * * *', nested: { tz: 'UTC' } },
      },
    });
    expect([...result.interpolatedKeys].sort()).toEqual([
      'DD_WATCHER_LOCAL_CRON',
      'DD_WATCHER_LOCAL_NESTED_TZ',
      'DD_WATCHER_LOCAL__FILE',
    ]);
  });

  test('an absent document passes through for the flattening step to refuse', () => {
    expect(interpolateConfigTree(undefined, {})).toEqual({
      tree: undefined,
      interpolatedKeys: new Set(),
    });
  });
});
