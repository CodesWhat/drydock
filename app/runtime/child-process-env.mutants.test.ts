import { describe, expect, test } from 'vitest';
import { buildHookCommandEnvironment } from './child-process-env.js';

const BASE_KEYS = [
  'HOME',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'LOGNAME',
  'PATH',
  'PWD',
  'SHELL',
  'TEMP',
  'TERM',
  'TMP',
  'TMPDIR',
  'TZ',
  'USER',
];

function envWithKeys(keys: string[]): NodeJS.ProcessEnv {
  return Object.fromEntries(keys.map((key) => [key, `value-of-${key}`]));
}

describe('buildHookCommandEnvironment mutant killers', () => {
  test.each(BASE_KEYS)('keeps %s from the parent environment', (key) => {
    expect(buildHookCommandEnvironment({}, envWithKeys([key]))).toEqual({
      [key]: `value-of-${key}`,
    });
  });

  test('keeps exactly the base allowlist and nothing else', () => {
    const secretName = ['DD', 'REGISTRY', 'HUB', 'PASSWORD'].join('_');
    const cloudName = ['AWS', 'SECRET', 'ACCESS', 'KEY'].join('_');
    const parent = {
      ...envWithKeys(BASE_KEYS),
      [secretName]: ['not', 'a', 'real', 'secret'].join('-'),
      [cloudName]: ['also', 'fake'].join('-'),
      '': 'empty-name',
    };

    const env = buildHookCommandEnvironment({}, parent);

    expect(Object.keys(env).sort()).toEqual([...BASE_KEYS].sort());
    expect(env).not.toHaveProperty(secretName);
    expect(env).not.toHaveProperty(cloudName);
  });

  test('allowlist matching is case sensitive and exact', () => {
    const env = buildHookCommandEnvironment({}, { home: 'x', HOMEDIR: 'y', PATHS: 'z' });

    expect(env).toEqual({});
  });

  test('omits allowlisted keys whose parent value is undefined', () => {
    const env = buildHookCommandEnvironment({}, { HOME: undefined, PATH: '/usr/bin' });

    expect(Object.keys(env)).toEqual(['PATH']);
    expect('HOME' in env).toBe(false);
  });

  test('omits prefixed keys whose parent value is undefined', () => {
    const env = buildHookCommandEnvironment({}, { APP_FLAG: undefined, APP_OTHER: '1' }, ['APP_']);

    expect(Object.keys(env)).toEqual(['APP_OTHER']);
  });

  test('applies no prefix allowance when none are passed', () => {
    const env = buildHookCommandEnvironment({}, { 'Stryker was here': 'x', APP_FLAG: '1' });

    expect(env).toEqual({});
  });

  test('prefix allowance only matches keys that start with the prefix', () => {
    const env = buildHookCommandEnvironment(
      {},
      { APP_FLAG: '1', MY_APP_FLAG: '2', app_flag: '3' },
      ['APP_'],
    );

    expect(env).toEqual({ APP_FLAG: '1' });
  });

  test('overrides win over parent values and add new keys', () => {
    const env = buildHookCommandEnvironment({ PATH: '/override', EXTRA: 'e' }, { PATH: '/parent' });

    expect(env).toEqual({ PATH: '/override', EXTRA: 'e' });
  });
});
