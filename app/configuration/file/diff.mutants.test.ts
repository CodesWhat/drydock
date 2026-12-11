import { configFileInterpolatedKeys, configFileSources, ddEnvVars } from '../index.js';
import { buildCandidateEnvAndDiff } from './diff.js';

// Pins diff ordering and secret-file stripping that Stryker flagged as unverified.

describe('buildCandidateEnvAndDiff output shape', () => {
  beforeEach(() => {
    Object.keys(ddEnvVars).forEach((key) => delete ddEnvVars[key]);
    Object.keys(configFileSources).forEach((key) => delete configFileSources[key]);
    configFileInterpolatedKeys.clear();
  });

  afterEach(() => {
    Object.keys(ddEnvVars).forEach((key) => delete ddEnvVars[key]);
    Object.keys(configFileSources).forEach((key) => delete configFileSources[key]);
    configFileInterpolatedKeys.clear();
  });

  test('changed, reload and restart are each returned sorted', () => {
    const { diff } = buildCandidateEnvAndDiff({
      DD_WATCHER_LOCAL_SOCKET: '/a',
      DD_SERVER_PORT: '1',
      DD_REGISTRY_HUB_URL: 'x',
      DD_LOG_LEVEL: 'debug',
      DD_ACTION_DOCKER_A_PRUNE: 'true',
    });

    expect(diff.changed).toStrictEqual([
      'DD_ACTION_DOCKER_A_PRUNE',
      'DD_LOG_LEVEL',
      'DD_REGISTRY_HUB_URL',
      'DD_SERVER_PORT',
      'DD_WATCHER_LOCAL_SOCKET',
    ]);
    expect(diff.reload).toStrictEqual(['action', 'registry', 'watcher']);
    expect(diff.restart).toStrictEqual(['log', 'server']);
  });

  test('a file-sourced secret path entry is dropped from the candidate env along with its value', () => {
    configFileSources.DD_REGISTRY_HUB_PASSWORD = 'file';
    ddEnvVars.DD_REGISTRY_HUB_PASSWORD = 'resolved-from-file';
    ddEnvVars.DD_REGISTRY_HUB_PASSWORD__FILE = '/run/secrets/hub';

    const { candidateEnv } = buildCandidateEnvAndDiff({});

    expect(Object.hasOwn(candidateEnv, 'DD_REGISTRY_HUB_PASSWORD')).toBe(false);
    expect(Object.hasOwn(candidateEnv, 'DD_REGISTRY_HUB_PASSWORD__FILE')).toBe(false);
  });
});
