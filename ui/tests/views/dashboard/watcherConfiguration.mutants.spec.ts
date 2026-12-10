import { getWatcherConfiguration } from '@/views/dashboard/watcherConfiguration';

describe('watcherConfiguration mutants', () => {
  it.each([null, undefined, 0, '', 'watcher', 5, true, false])(
    'returns an empty object for non-object watcher %j',
    (watcher) => {
      expect(getWatcherConfiguration(watcher)).toEqual({});
    },
  );

  it('returns the configuration object by reference', () => {
    const configuration = { cron: '0 * * * *' };
    expect(getWatcherConfiguration({ configuration })).toBe(configuration);
  });

  it('prefers configuration over config', () => {
    const configuration = { cron: 'a' };
    const config = { cron: 'b' };
    expect(getWatcherConfiguration({ configuration, config })).toBe(configuration);
  });

  it('falls back to config when configuration is absent or null', () => {
    const config = { cron: 'b' };
    expect(getWatcherConfiguration({ config })).toBe(config);
    expect(getWatcherConfiguration({ configuration: null, config })).toBe(config);
    expect(getWatcherConfiguration({ configuration: undefined, config })).toBe(config);
  });

  it('ignores a truthy non-object configuration and falls through to config', () => {
    const config = { cron: 'b' };
    expect(getWatcherConfiguration({ configuration: 'oops', config })).toBe(config);
    expect(getWatcherConfiguration({ configuration: 42, config })).toBe(config);
    expect(getWatcherConfiguration({ configuration: true, config })).toBe(config);
  });

  it('returns an empty object when neither field is an object', () => {
    expect(getWatcherConfiguration({})).toEqual({});
    expect(getWatcherConfiguration({ configuration: 'x', config: 'y' })).toEqual({});
    expect(getWatcherConfiguration({ configuration: 1, config: 2 })).toEqual({});
    expect(getWatcherConfiguration({ configuration: null, config: null })).toEqual({});
    expect(getWatcherConfiguration({ config: 'only-a-string' })).toEqual({});
    expect(getWatcherConfiguration({ config: 7 })).toEqual({});
  });
});
