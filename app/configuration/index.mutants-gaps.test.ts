import os from 'node:os';
import * as configuration from './index.js';

// Pins module constants and schema keys in configuration/index.ts that Stryker flagged as
// unverified: output size bounds, built-in defaults, worker image pins, the base path pattern,
// the cosign trust policy schema and the file-layer secret path filter.

let envSnapshot: Record<string, string | undefined>;
let secretPathsSnapshot: Record<string, string>;

beforeEach(() => {
  envSnapshot = { ...configuration.ddEnvVars };
  secretPathsSnapshot = { ...configuration.configFileSecretPaths };
  for (const key of Object.keys(configuration.ddEnvVars)) {
    if (key.startsWith('DD_SECURITY_')) {
      delete configuration.ddEnvVars[key];
    }
  }
});

afterEach(() => {
  for (const key of Object.keys(configuration.ddEnvVars)) {
    delete configuration.ddEnvVars[key];
  }
  Object.assign(configuration.ddEnvVars, envSnapshot);
  for (const key of Object.keys(configuration.configFileSecretPaths)) {
    delete configuration.configFileSecretPaths[key];
  }
  Object.assign(configuration.configFileSecretPaths, secretPathsSnapshot);
  vi.restoreAllMocks();
});

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

describe('scanner output size bounds', () => {
  test('defaults to 64 MiB for trivy and 128 MiB for grype', () => {
    const security = configuration.getSecurityConfiguration();

    expect(security.trivy.maxOutputBytes).toBe(67108864);
    expect(security.grype.maxOutputBytes).toBe(134217728);
  });

  test.each([
    ['TRIVY', 'trivy'],
    ['GRYPE', 'grype'],
  ] as const)('%s accepts exactly 1 MiB and 1 GiB and rejects one byte outside', (upper, lower) => {
    const key = `DD_SECURITY_${upper}_MAXOUTPUTBYTES`;

    configuration.ddEnvVars[key] = String(MIB);
    expect(configuration.getSecurityConfiguration()[lower].maxOutputBytes).toBe(1048576);
    configuration.ddEnvVars[key] = String(MIB - 1);
    expect(() => configuration.getSecurityConfiguration()).toThrow();

    configuration.ddEnvVars[key] = String(GIB);
    expect(configuration.getSecurityConfiguration()[lower].maxOutputBytes).toBe(1073741824);
    configuration.ddEnvVars[key] = String(GIB + 1);
    expect(() => configuration.getSecurityConfiguration()).toThrow();
  });
});

describe('security built-in defaults', () => {
  test('block severities default to CRITICAL and HIGH', () => {
    expect(configuration.getSecurityConfiguration().blockSeverities).toStrictEqual([
      'CRITICAL',
      'HIGH',
    ]);
    expect(configuration.getSecurityBlockSeverities()).toStrictEqual(['CRITICAL', 'HIGH']);
  });

  test('only invalid block severities fall back to CRITICAL and HIGH', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    configuration.ddEnvVars.DD_SECURITY_BLOCK_SEVERITY = 'bogus';

    expect(configuration.getSecurityConfiguration().blockSeverities).toStrictEqual([
      'CRITICAL',
      'HIGH',
    ]);
  });

  test('sbom formats default to spdx-json', () => {
    expect(configuration.getSecurityConfiguration().sbom.formats).toStrictEqual(['spdx-json']);
  });

  test('worker memory defaults to 1 GiB and enforces a 6 MiB floor', () => {
    expect(configuration.getSecurityConfiguration().docker.workerMemoryBytes).toBe(1073741824);

    configuration.ddEnvVars.DD_SECURITY_WORKER_MEMORY = '6m';
    expect(configuration.getSecurityConfiguration().docker.workerMemoryBytes).toBe(6291456);
    configuration.ddEnvVars.DD_SECURITY_WORKER_MEMORY = '6291455';
    expect(() => configuration.getSecurityConfiguration()).toThrow(
      'Invalid DD_SECURITY_WORKER_MEMORY value: 6291455',
    );
  });

  test('scanner worker images are pinned to a tag and an index digest', () => {
    const security = configuration.getSecurityConfiguration();

    expect(security.trivy.workerImage).toMatch(
      /^ghcr\.io\/aquasecurity\/trivy:[\w.-]+@sha256:[0-9a-f]{64}$/,
    );
    expect(security.grype.workerImage).toMatch(
      /^ghcr\.io\/anchore\/grype:[\w.-]+@sha256:[0-9a-f]{64}$/,
    );
    expect(security.syft.workerImage).toMatch(
      /^ghcr\.io\/anchore\/syft:[\w.-]+@sha256:[0-9a-f]{64}$/,
    );
    expect(security.signature.cosign.workerImage).toMatch(
      /^ghcr\.io\/sigstore\/cosign\/cosign:[\w.-]+@sha256:[0-9a-f]{64}$/,
    );
  });
});

describe('invalid SBOM format warning', () => {
  test('names the allowed values when every format is invalid', async () => {
    const { setWarnLogger } = await import('../log/warn.js');
    const warn = vi.fn();
    setWarnLogger({ warn });
    configuration.ddEnvVars.DD_SECURITY_SBOM_FORMATS = 'bogus';

    expect(configuration.getSecurityConfiguration().sbom.formats).toStrictEqual(['spdx-json']);
    expect(warn).toHaveBeenCalledWith(
      'Invalid DD_SECURITY_SBOM_FORMATS values: bogus. Allowed values: spdx-json, cyclonedx-json. Falling back to defaults: spdx-json.',
    );
    setWarnLogger({ warn: (message: string) => console.warn(message) });
  });
});

describe('DD_SECURITY_*_ARGS validation', () => {
  test.each(['[1]', '[null]', '[{}]', '[["x"]]', '[" "]', '["a\\u0000b"]', '{}', 'nope'])(
    'rejects %s',
    (raw) => {
      configuration.ddEnvVars.DD_SECURITY_TRIVY_ARGS = raw;

      expect(() => configuration.getSecurityConfiguration()).toThrow(
        'DD_SECURITY_TRIVY_ARGS must be a JSON array of strings',
      );
    },
  );
});

describe('normalizeServerBasePath pattern', () => {
  test.each([
    ['/a', '/a'],
    ['a/b', '/a/b'],
    ['//a//', '/a'],
    ['/a.b_c~d-e/f1', '/a.b_c~d-e/f1'],
    ['', ''],
    ['/', ''],
  ])('normalizes %j to %j', (input, expected) => {
    expect(configuration.normalizeServerBasePath(input)).toBe(expected);
  });

  test.each(['/a b', '/a b/c', '/a/b c', '/a//b', '/a?x', '/a/..', '/../a', '/a#b', '/é'])(
    'rejects %j',
    (input) => {
      expect(configuration.normalizeServerBasePath(input)).toBeUndefined();
    },
  );
});

describe('cosign trust policy schema', () => {
  test('defaults to empty regexps, verify and no keys directory', () => {
    expect(configuration.getCosignTrustPolicyConfiguration()).toStrictEqual({
      identityRegexp: '',
      issuerRegexp: '',
      unconfigured: 'verify',
      keysDir: '',
    });
  });

  test('accepts explicitly empty values', () => {
    configuration.ddEnvVars.DD_SECURITY_COSIGN_IDENTITYREGEXP = '';
    configuration.ddEnvVars.DD_SECURITY_COSIGN_ISSUERREGEXP = '';
    configuration.ddEnvVars.DD_SECURITY_COSIGN_KEYSDIR = '';

    expect(configuration.getCosignTrustPolicyConfiguration()).toStrictEqual({
      identityRegexp: '',
      issuerRegexp: '',
      unconfigured: 'verify',
      keysDir: '',
    });
  });

  test.each([
    ['verify', 'verify'],
    ['WARN', 'warn'],
    ['Skip', 'skip'],
  ])('maps unconfigured %s to %s', (raw, expected) => {
    configuration.ddEnvVars.DD_SECURITY_COSIGN_UNCONFIGURED = raw;

    expect(configuration.getCosignTrustPolicyConfiguration().unconfigured).toBe(expected);
    expect(configuration.getSecurityConfiguration().enabled).toBe(false);
  });

  test('rejects an unknown unconfigured value', () => {
    configuration.ddEnvVars.DD_SECURITY_COSIGN_UNCONFIGURED = 'bogus';

    expect(() => configuration.getCosignTrustPolicyConfiguration()).toThrow('unconfigured');
  });

  test('accepts a keys directory without path traversal', () => {
    configuration.ddEnvVars.DD_SECURITY_COSIGN_KEYSDIR = os.tmpdir();

    expect(configuration.getCosignTrustPolicyConfiguration().keysDir).not.toBe('');
  });

  test.each(['/tmp/a..b', '../keys', '/tmp/keys/..', 'x/../y'])(
    'rejects the keys directory %s by name',
    (value) => {
      configuration.ddEnvVars.DD_SECURITY_COSIGN_KEYSDIR = value;

      expect(() => configuration.getCosignTrustPolicyConfiguration()).toThrow('no path traversal');
      expect(() => configuration.getSecurityConfiguration()).toThrow('no path traversal');
    },
  );

  test('rejects a cosign key path with traversal by name', () => {
    configuration.ddEnvVars.DD_SECURITY_COSIGN_KEY = '/tmp/a/../b';

    expect(() => configuration.getSecurityConfiguration()).toThrow('no path traversal');
  });
});

describe('configFileSecretPaths filter', () => {
  test('a __FILE key the environment overrode is not recorded even when interpolated', async () => {
    process.env.DD_GAPS_MIXED = 'literal';
    try {
      vi.resetModules();
      const { setConfigFileLayer } = await import('./file/layer.js');
      setConfigFileLayer(
        { DD_GAPS_MIXED__FILE: '/run/secrets/gaps-mixed' },
        new Set(['DD_GAPS_MIXED__FILE']),
      );
      const fresh = await import('./index.js');

      expect(fresh.configFileSources.DD_GAPS_MIXED).toBe('env');
      expect(fresh.configFileInterpolatedKeys.has('DD_GAPS_MIXED')).toBe(true);
      expect(fresh.configFileSecretPaths).toStrictEqual({});
    } finally {
      delete process.env.DD_GAPS_MIXED;
    }
  });
});
