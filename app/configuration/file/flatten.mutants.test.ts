import { describe, expect, test } from 'vitest';
import { flattenConfigTree } from './flatten.js';

// Written out by hand on purpose: deriving this from the module's own export would hide a
// key that had been blanked out of it.
const ENV_ONLY_KEYS = [
  'DD_AGENT_ALLOW_INSECURE_SECRET',
  'DD_AGENT_SECRET',
  'DD_AGENT_SECRET_FILE',
  'DD_ALLOW_INSECURE_ROOT',
  'DD_ANONYMOUS_AUTH_CONFIRM',
  'DD_AUTH_ANONYMOUS_CONFIRM',
  'DD_CONFIG_WATCH',
  'DD_CONTAINERS_QUERY_CACHE_MAX_ENTRIES',
  'DD_DEFAULT_CACHE_MAX_ENTRIES',
  'DD_EVENT_HANDLER_TIMEOUT_MS',
  'DD_HOOKS_ALLOWED_COMMANDS',
  'DD_HOOKS_ALLOW_IMAGE_LABELS',
  'DD_HOOKS_ENABLED',
  'DD_OUTBOUND_HTTP_TIMEOUT_MS',
  'DD_RUN_AS_ROOT',
  'DD_SECURITY_SCAN_DIGEST_CACHE_MAX_ENTRIES',
  'DD_SECURITY_STATE_CACHE_MAX_ENTRIES',
  'DD_SECURITY_STATE_CACHE_TTL_MS',
  'DD_SSE_DEBUG_LOG_IP',
  'DD_SSE_MAX_CLIENTS',
  'DD_UI_MATURITY_THRESHOLD_DAYS',
  'DD_UPDATE_HEALTH_GATE_HEARTBEAT_MS',
  'DD_UPDATE_LIFECYCLE_CACHE_MAX_ENTRIES',
  'DD_UPDATE_LIFECYCLE_CACHE_TTL_MS',
  'DD_UPDATE_MAX_CONCURRENT',
  'DD_UPDATE_OPERATION_ACTIVE_TTL_MS',
  'DD_UPDATE_OPERATION_MAX_ENTRIES',
  'DD_UPDATE_OPERATION_RETENTION_DAYS',
  'DD_UPDATE_POLICY_RETENTION_CACHE_MAX_ENTRIES',
  'DD_UPDATE_POLICY_RETENTION_CACHE_TTL_MS',
  'DD_UPDATE_POST_START_LIVENESS_GRACE_MS',
  'DD_UPDATE_RECOVERY_BOOT_CONCURRENCY',
];

const ENV_ONLY_MESSAGE_TAIL =
  'is only read from the environment in this release, not from a config file; set it as an environment variable instead';

describe('flattenConfigTree env-only keys', () => {
  test.each(ENV_ONLY_KEYS)('%s is rejected as a scalar', (envKey) => {
    const yamlKey = envKey.slice('DD_'.length).toLowerCase();
    expect(() => flattenConfigTree({ [yamlKey]: 'x' })).toThrow(
      new Error(`${yamlKey}: ${envKey} ${ENV_ONLY_MESSAGE_TAIL}`),
    );
  });

  test.each(ENV_ONLY_KEYS)('%s is rejected as a _file pointer', (envKey) => {
    const yamlKey = envKey.slice('DD_'.length).toLowerCase();
    expect(() => flattenConfigTree({ [yamlKey]: { _file: '/run/secrets/x' } })).toThrow(
      new Error(`${yamlKey}._file: ${envKey} ${ENV_ONLY_MESSAGE_TAIL}`),
    );
  });

  test('a nested path that flattens to an env-only key is rejected with its yaml path', () => {
    expect(() => flattenConfigTree({ agent: { secret: 'x' } })).toThrow(
      new Error(`agent.secret: DD_AGENT_SECRET ${ENV_ONLY_MESSAGE_TAIL}`),
    );
  });

  test('a key that merely starts with an env-only key is accepted', () => {
    expect(flattenConfigTree({ agent: { secretary: 'x' } })).toStrictEqual({
      DD_AGENT_SECRETARY: 'x',
    });
  });
});

describe('flattenConfigTree messages', () => {
  test('rejects a key with punctuation', () => {
    expect(() => flattenConfigTree({ 'a.b': 1 })).toThrow(
      new Error(
        'a.b: key "a.b" must match ^[A-Za-z0-9_]+$ (no punctuation, since no DD_ variable can contain one)',
      ),
    );
  });

  test('rejects a reserved key', () => {
    expect(() => flattenConfigTree({ a: { constructor: 1 } })).toThrow(
      new Error('a.constructor: "constructor" is a reserved key name'),
    );
  });

  test('rejects a scalar that flattens to a key ending in the file suffix', () => {
    expect(() => flattenConfigTree({ a: { _: 1 } })).not.toThrow();
    expect(() => flattenConfigTree({ x_: { _file: 1 } })).toThrow(
      new Error('x_._file: must be a non-empty string'),
    );
    expect(() => flattenConfigTree({ x__file: 1 })).toThrow(
      new Error(
        'x__file: flattens to DD_X__FILE, but the "__FILE" suffix is reserved for a "_file" mapping ' +
          '(e.g. `{ _file: /run/secrets/x }`), not a scalar value',
      ),
    );
  });

  test('rejects a __FILE substring inside a key with the contains message, even under a _file node', () => {
    expect(() => flattenConfigTree({ x__file: { _file: '/p' } })).toThrow(
      new Error(
        'x__file: flattens to DD_X__FILE, which contains "__FILE"; ' +
          'that substring is reserved for the secret-file suffix and cannot appear inside a key',
      ),
    );
    expect(() => flattenConfigTree({ a_: { _file_b: 1 } })).toThrow(
      new Error(
        'a_._file_b: flattens to DD_A___FILE_B, which contains "__FILE"; ' +
          'that substring is reserved for the secret-file suffix and cannot appear inside a key',
      ),
    );
  });

  test('rejects a _file mapping with other keys and lists them', () => {
    expect(() => flattenConfigTree({ a: { _file: '/p', x: 1, y: 2 } })).toThrow(
      new Error('a: a "_file" mapping must contain "_file" and nothing else (found: x, y)'),
    );
  });

  test('rejects an empty _file value and names the original key spelling', () => {
    expect(() => flattenConfigTree({ a: { _File: '  ' } })).toThrow(
      new Error('a._File: must be a non-empty string'),
    );
    expect(() => flattenConfigTree({ a: { _file: 5 } })).toThrow(
      new Error('a._file: must be a non-empty string'),
    );
  });

  test('rejects sequences', () => {
    expect(() => flattenConfigTree({ a: [1] })).toThrow(
      new Error(
        'a: sequence values are not supported ' +
          '(list-shaped settings are comma-delimited strings, owned by their existing parsers)',
      ),
    );
  });

  test('rejects a _file pointer next to a direct value for the same setting', () => {
    expect(() => flattenConfigTree({ a: { _file: '/p' }, a_: 'x' })).not.toThrow();
    expect(() => flattenConfigTree({ foo: { _file: '/p' }, FOO: 'x' })).toThrow(
      new Error(
        'foo._file sets DD_FOO__FILE as a secret file, but FOO also sets DD_FOO directly; a value cannot be both',
      ),
    );
  });

  test('rejects a non-mapping root', () => {
    expect(() => flattenConfigTree([])).toThrow(new Error('the document root must be a mapping'));
  });
});

describe('flattenConfigTree flattening', () => {
  test('a key that is six characters longer than another is not mistaken for its secret file', () => {
    expect(flattenConfigTree({ a: '1', axxxxxx: '2' })).toStrictEqual({
      DD_A: '1',
      DD_AXXXXXX: '2',
    });
  });

  test('a _file pointer flattens to the __FILE key', () => {
    expect(
      flattenConfigTree({ registry: { hub: { password: { _file: '/run/secrets/p' } } } }),
    ).toStrictEqual({
      DD_REGISTRY_HUB_PASSWORD__FILE: '/run/secrets/p',
    });
  });

  test('coerces scalars and skips null', () => {
    expect(flattenConfigTree({ a: true, b: false, c: 3, d: 'x', e: null })).toStrictEqual({
      DD_A: 'true',
      DD_B: 'false',
      DD_C: '3',
      DD_D: 'x',
    });
  });
});
