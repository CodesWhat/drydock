import { configFileInterpolatedKeys, configFileSources, ddEnvVars } from '../index.js';
import { resolveCandidateEnvAndDiff } from './candidate.js';

// Pins candidate diff metadata that Stryker flagged as unverified.

describe('resolveCandidateEnvAndDiff metadata', () => {
  let envSnapshot: typeof ddEnvVars;
  let sourcesSnapshot: typeof configFileSources;
  let interpolatedSnapshot: Set<string>;

  beforeEach(() => {
    envSnapshot = { ...ddEnvVars };
    sourcesSnapshot = { ...configFileSources };
    interpolatedSnapshot = new Set(configFileInterpolatedKeys);
    for (const key of Object.keys(ddEnvVars)) delete ddEnvVars[key];
    for (const key of Object.keys(configFileSources)) delete configFileSources[key];
    configFileInterpolatedKeys.clear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const key of Object.keys(ddEnvVars)) delete ddEnvVars[key];
    for (const key of Object.keys(configFileSources)) delete configFileSources[key];
    Object.assign(ddEnvVars, envSnapshot);
    Object.assign(configFileSources, sourcesSnapshot);
    configFileInterpolatedKeys.clear();
    for (const key of interpolatedSnapshot) configFileInterpolatedKeys.add(key);
  });

  test('only DD_*__FILE process variables are pulled into the candidate', async () => {
    vi.stubEnv('DD_REGISTRY_HUB_PRIVATE_LOGIN', 'plain-value');

    const result = await resolveCandidateEnvAndDiff({});

    expect(Object.hasOwn(result.candidateEnv, 'DD_REGISTRY_HUB_PRIVATE_LOGIN')).toBe(false);
    expect(Object.hasOwn(result.candidateSources, 'DD_REGISTRY_HUB_PRIVATE_LOGIN')).toBe(false);
  });

  test('a __FILE process variable outside the DD_ namespace is not pulled into the candidate', async () => {
    vi.stubEnv('OTHER_TOOL_CREDENTIAL__FILE', '/run/secrets/other');

    const result = await resolveCandidateEnvAndDiff({});

    expect(Object.hasOwn(result.candidateEnv, 'OTHER_TOOL_CREDENTIAL__FILE')).toBe(false);
    expect(Object.hasOwn(result.candidateSources, 'OTHER_TOOL_CREDENTIAL')).toBe(false);
  });

  test('keys whose value is identical in the live and candidate env are not reported as changed', async () => {
    ddEnvVars.DD_LOG_LEVEL = 'info';
    configFileSources.DD_LOG_LEVEL = 'env';
    ddEnvVars.DD_SERVER_PORT = '3000';
    configFileSources.DD_SERVER_PORT = 'file';

    const result = await resolveCandidateEnvAndDiff({ DD_SERVER_PORT: '4000' });

    expect(result.diff.changed).toStrictEqual(['DD_SERVER_PORT']);
  });

  test('a source change alone applies the key, and apply keys come back sorted', async () => {
    vi.stubEnv('DD_LOG_LEVEL', 'debug');
    ddEnvVars.DD_LOG_LEVEL = 'debug';
    configFileSources.DD_LOG_LEVEL = 'file';
    ddEnvVars.DD_SERVER_PORT = '3000';
    configFileSources.DD_SERVER_PORT = 'file';

    const result = await resolveCandidateEnvAndDiff({
      DD_LOG_LEVEL: 'debug',
      DD_SERVER_PORT: '4000',
    });

    expect(result.diff.changed).toStrictEqual(['DD_SERVER_PORT']);
    expect(result.applyKeys).toStrictEqual(['DD_LOG_LEVEL', 'DD_SERVER_PORT']);
  });

  test('an interpolation change alone applies the key even when its source stays env', async () => {
    vi.stubEnv('DD_LOG_LEVEL', 'debug');
    ddEnvVars.DD_LOG_LEVEL = 'debug';
    configFileSources.DD_LOG_LEVEL = 'env';
    configFileInterpolatedKeys.add('DD_LOG_LEVEL');

    const result = await resolveCandidateEnvAndDiff({ DD_LOG_LEVEL: 'debug' });

    expect(result.candidateSources.DD_LOG_LEVEL).toBe('env');
    expect(result.diff.changed).toStrictEqual([]);
    expect(result.applyKeys).toStrictEqual(['DD_LOG_LEVEL']);
  });

  test('restart sections are returned sorted by section name', async () => {
    const result = await resolveCandidateEnvAndDiff({
      DD_SERVER_PORT: '1',
      DD_SERVERX_FLAG: '1',
    });

    // 'DD_SERVERX_FLAG' sorts before 'DD_SERVER_PORT' by key, so only an explicit sort orders sections.
    expect(result.diff.changed).toStrictEqual(['DD_SERVERX_FLAG', 'DD_SERVER_PORT']);
    expect(result.diff.restart).toStrictEqual(['server', 'serverx']);
    expect(result.diff.reload).toStrictEqual([]);
  });
});
