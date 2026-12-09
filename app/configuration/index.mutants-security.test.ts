import { setWarnLogger } from '../log/warn.js';
import * as configuration from './index.js';

// Pins DD_SECURITY_*, DD_ALERTS_* and DD_PUBLIC_URL parsing behavior that Stryker flagged as unverified.

let envSnapshot: Record<string, string | undefined>;

beforeEach(() => {
  envSnapshot = { ...configuration.ddEnvVars };
  for (const key of Object.keys(configuration.ddEnvVars)) {
    if (key.startsWith('DD_SECURITY_') || key.startsWith('DD_ALERTS_')) {
      delete configuration.ddEnvVars[key];
    }
  }
});

afterEach(() => {
  for (const key of Object.keys(configuration.ddEnvVars)) {
    delete configuration.ddEnvVars[key];
  }
  Object.assign(configuration.ddEnvVars, envSnapshot);
  setWarnLogger({ warn: (message: string) => console.warn(message) });
  vi.restoreAllMocks();
});

describe('getSecurityConfiguration nested defaults', () => {
  // A section key joi strips as unknown still makes the section "present", so the section's own
  // field defaults resolve instead of the bare `.default({})`.
  test('a section with only an unknown key still resolves its string defaults to empty values', () => {
    configuration.ddEnvVars.DD_SECURITY_DOCKER_UNUSED = 'x';
    configuration.ddEnvVars.DD_SECURITY_TRIVY_UNUSED = 'x';
    configuration.ddEnvVars.DD_SECURITY_TRIVY_IMAGE_UNUSED = 'x';
    configuration.ddEnvVars.DD_SECURITY_COSIGN_UNUSED = 'x';

    const security = configuration.getSecurityConfiguration();

    expect(security.docker.host).toBe('');
    expect(security.trivy.server).toBe('');
    expect(security.trivy.imageSrc).toBe('');
    expect(security.signature.cosign.identity).toBe('');
    expect(security.signature.cosign.issuer).toBe('');
  });

  test('a worker section without a memory value keeps the default worker memory', () => {
    configuration.ddEnvVars.DD_SECURITY_WORKER_UNUSED = 'x';

    expect(configuration.getSecurityConfiguration().docker.workerMemoryBytes).toBe(
      1024 * 1024 * 1024,
    );
  });

  test('a verify section without signatures keeps signature verification off', () => {
    configuration.ddEnvVars.DD_SECURITY_VERIFY_UNUSED = 'x';

    expect(configuration.getSecurityConfiguration().signature.verify).toBe(false);
  });

  test('an sbom section without enabled keeps sbom generation off', () => {
    configuration.ddEnvVars.DD_SECURITY_SBOM_GENERATOR = 'trivy';

    const { sbom } = configuration.getSecurityConfiguration();

    expect(sbom.enabled).toBe(false);
    expect(sbom.generator).toBe('trivy');
  });

  test('a gate section without relative keeps the no-worse allowance off', () => {
    configuration.ddEnvVars.DD_SECURITY_GATE_MODE = 'on';

    expect(configuration.getSecurityConfiguration().gate).toStrictEqual({
      mode: 'on',
      allowNoWorse: false,
    });
  });

  test('a prune section without onblock keeps pruning on block enabled', () => {
    configuration.ddEnvVars.DD_SECURITY_PRUNE_UNUSED = 'x';

    expect(configuration.getSecurityConfiguration().prune.onBlock).toBe(true);
  });
});

describe('getSecurityConfiguration explicit values', () => {
  test.each([
    ['block', 'block'],
    ['warn', 'warn'],
    ['WARN', 'warn'],
  ])('availability policy %s resolves to %s', (input, expected) => {
    configuration.ddEnvVars.DD_SECURITY_AVAILABILITY_POLICY = input;

    expect(configuration.getSecurityConfiguration().availabilityPolicy).toBe(expected);
  });

  test.each(['http', 'https'])('docker protocol %s is accepted', (protocol) => {
    configuration.ddEnvVars.DD_SECURITY_DOCKER_PROTOCOL = protocol;

    expect(configuration.getSecurityConfiguration().docker.protocol).toBe(protocol);
  });

  test('docker port above the lowest value is accepted', () => {
    configuration.ddEnvVars.DD_SECURITY_DOCKER_PORT = '2376';

    expect(configuration.getSecurityConfiguration().docker.port).toBe(2376);
  });

  test('docker port 0 is rejected', () => {
    configuration.ddEnvVars.DD_SECURITY_DOCKER_PORT = '0';

    expect(() => configuration.getSecurityConfiguration()).toThrow('"docker.port"');
  });

  test('docker host may be explicitly empty', () => {
    configuration.ddEnvVars.DD_SECURITY_DOCKER_HOST = '';

    expect(configuration.getSecurityConfiguration().docker.host).toBe('');
  });

  test.each([
    ['auto', 'auto'],
    ['trivy', 'trivy'],
    ['syft', 'syft'],
    ['SYFT', 'syft'],
  ])('sbom generator %s resolves to %s', (input, expected) => {
    configuration.ddEnvVars.DD_SECURITY_SBOM_GENERATOR = input;

    expect(configuration.getSecurityConfiguration().sbom.generator).toBe(expected);
  });

  test.each([
    ['on', 'on'],
    ['off', 'off'],
    ['OFF', 'off'],
  ])('gate mode %s resolves to %s', (input, expected) => {
    configuration.ddEnvVars.DD_SECURITY_GATE_MODE = input;

    expect(configuration.getSecurityConfiguration().gate.mode).toBe(expected);
  });

  test.each([
    ['DD_SECURITY_TRIVY_ARGS', 'trivy'],
    ['DD_SECURITY_GRYPE_ARGS', 'grype'],
    ['DD_SECURITY_SYFT_ARGS', 'syft'],
  ] as const)('%s may be explicitly empty', (envName, scanner) => {
    configuration.ddEnvVars[envName] = '';

    expect(configuration.getSecurityConfiguration()[scanner].extraArgs).toStrictEqual([]);
  });

  test('a whitespace-only scanner args value is treated as no extra args', () => {
    configuration.ddEnvVars.DD_SECURITY_TRIVY_ARGS = '   ';

    expect(configuration.getSecurityConfiguration().trivy.extraArgs).toStrictEqual([]);
  });

  test('scan cron may be explicitly empty', () => {
    configuration.ddEnvVars.DD_SECURITY_SCAN_CRON = '';

    expect(configuration.getSecurityConfiguration().scan.cron).toBe('');
  });

  test('unknown DD_SECURITY_* keys are ignored rather than rejected', () => {
    configuration.ddEnvVars.DD_SECURITY_NOSUCHSETTING = 'x';
    configuration.ddEnvVars.DD_SECURITY_SCANNER = 'trivy';

    expect(configuration.getSecurityConfiguration().scanner).toBe('trivy');
  });
});

describe('getSecurityConfiguration validation errors', () => {
  test('backend=remote without any trivy server setting is rejected', () => {
    configuration.ddEnvVars.DD_SECURITY_BACKEND = 'remote';
    configuration.ddEnvVars.DD_SECURITY_SCANNER = 'trivy';

    expect(() => configuration.getSecurityConfiguration()).toThrow(
      'DD_SECURITY_BACKEND=remote requires DD_SECURITY_SCANNER=trivy and DD_SECURITY_TRIVY_SERVER',
    );
  });

  test('backend=remote with a whitespace-only trivy server is rejected', () => {
    configuration.ddEnvVars.DD_SECURITY_BACKEND = 'remote';
    configuration.ddEnvVars.DD_SECURITY_SCANNER = 'trivy';
    configuration.ddEnvVars.DD_SECURITY_TRIVY_SERVER = '   ';

    expect(() => configuration.getSecurityConfiguration()).toThrow(
      'DD_SECURITY_BACKEND=remote requires',
    );
  });

  test.each(['64mb', '512mfoo', '1.5g', '12x', 'g1'])(
    'worker memory %j is rejected, not partially parsed',
    (memory) => {
      configuration.ddEnvVars.DD_SECURITY_WORKER_MEMORY = memory;

      expect(() => configuration.getSecurityConfiguration()).toThrow(
        `Invalid DD_SECURITY_WORKER_MEMORY value: ${memory}`,
      );
    },
  );

  test.each([
    ['1536m', 1536 * 1024 ** 2],
    ['2G', 2 * 1024 ** 3],
    ['6144k', 6 * 1024 ** 2],
    ['8388608', 8 * 1024 ** 2],
  ])('worker memory %j parses to %d bytes', (memory, bytes) => {
    configuration.ddEnvVars.DD_SECURITY_WORKER_MEMORY = memory;

    expect(configuration.getSecurityConfiguration().docker.workerMemoryBytes).toBe(bytes);
  });

  test.each([
    ['../cosign.key'],
    ['/keys/../cosign.key'],
    ['keys/sub/../cosign.key'],
    ['/keys/cosign.key..'],
  ])('cosign key %j is rejected by the path traversal pattern', (key) => {
    configuration.ddEnvVars.DD_SECURITY_COSIGN_KEY = key;

    expect(() => configuration.getSecurityConfiguration()).toThrow(/no path traversal/);
  });

  test('a whitespace-only cosign key names DD_SECURITY_COSIGN_KEY in the error', () => {
    configuration.ddEnvVars.DD_SECURITY_COSIGN_KEY = '  ';

    expect(() => configuration.getSecurityConfiguration()).toThrow(
      'DD_SECURITY_COSIGN_KEY cannot be empty',
    );
  });

  test('a whitespace-only cosign keys dir names DD_SECURITY_COSIGN_KEYSDIR in the error', () => {
    configuration.ddEnvVars.DD_SECURITY_COSIGN_KEYSDIR = '  ';

    expect(() => configuration.getSecurityConfiguration()).toThrow(
      'DD_SECURITY_COSIGN_KEYSDIR cannot be empty',
    );
    expect(() => configuration.getCosignTrustPolicyConfiguration()).toThrow(
      'DD_SECURITY_COSIGN_KEYSDIR cannot be empty',
    );
  });
});

describe('security list parsing warnings', () => {
  test('empty entries in the block severity list are dropped silently', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    configuration.ddEnvVars.DD_SECURITY_BLOCK_SEVERITY = 'high,,critical, ';

    expect(configuration.getSecurityConfiguration().blockSeverities).toStrictEqual([
      'HIGH',
      'CRITICAL',
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  test('a block severity list of only separators falls back to the defaults silently', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    configuration.ddEnvVars.DD_SECURITY_BLOCK_SEVERITY = ' , ,';

    expect(configuration.getSecurityConfiguration().blockSeverities).toStrictEqual([
      'CRITICAL',
      'HIGH',
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  test('empty entries in the sbom format list are dropped silently', () => {
    const warn = vi.fn();
    setWarnLogger({ warn });
    configuration.ddEnvVars.DD_SECURITY_SBOM_FORMATS = 'spdx-json,,cyclonedx-json';

    expect(configuration.getSecurityConfiguration().sbom.formats).toStrictEqual([
      'spdx-json',
      'cyclonedx-json',
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  test('an sbom format list of only separators falls back to the default silently', () => {
    const warn = vi.fn();
    setWarnLogger({ warn });
    configuration.ddEnvVars.DD_SECURITY_SBOM_FORMATS = ',';

    expect(configuration.getSecurityConfiguration().sbom.formats).toStrictEqual(['spdx-json']);
    expect(warn).not.toHaveBeenCalled();
  });

  test('an all-invalid sbom format list warns and falls back to the default', () => {
    const warn = vi.fn();
    setWarnLogger({ warn });
    configuration.ddEnvVars.DD_SECURITY_SBOM_FORMATS = 'xml';

    expect(configuration.getSecurityConfiguration().sbom.formats).toStrictEqual(['spdx-json']);
    expect(warn).toHaveBeenCalledWith(
      'Invalid DD_SECURITY_SBOM_FORMATS values: xml. Allowed values: spdx-json, cyclonedx-json. Falling back to defaults: spdx-json.',
    );
  });
});

describe('getCosignTrustPolicyConfiguration', () => {
  test('accepts explicitly empty identity, issuer and regexp settings', () => {
    configuration.ddEnvVars.DD_SECURITY_COSIGN_IDENTITY = '';
    configuration.ddEnvVars.DD_SECURITY_COSIGN_ISSUER = '';
    configuration.ddEnvVars.DD_SECURITY_COSIGN_IDENTITYREGEXP = '';
    configuration.ddEnvVars.DD_SECURITY_COSIGN_ISSUERREGEXP = '';

    expect(configuration.getCosignTrustPolicyConfiguration()).toStrictEqual({
      identityRegexp: '',
      issuerRegexp: '',
      unconfigured: 'verify',
      keysDir: '',
    });
  });

  test('accepts explicitly empty regexp settings through the security configuration too', () => {
    configuration.ddEnvVars.DD_SECURITY_COSIGN_IDENTITYREGEXP = '';
    configuration.ddEnvVars.DD_SECURITY_COSIGN_ISSUERREGEXP = '';

    expect(() => configuration.getSecurityConfiguration()).not.toThrow();
  });

  test('ignores cosign settings that belong to the signature verifier', () => {
    configuration.ddEnvVars.DD_SECURITY_COSIGN_COMMAND = 'cosign';
    configuration.ddEnvVars.DD_SECURITY_COSIGN_UNCONFIGURED = 'WARN';

    expect(configuration.getCosignTrustPolicyConfiguration().unconfigured).toBe('warn');
  });
});

describe('cosign trust policy keys dir and unconfigured mode', () => {
  test.each([['../keys'], ['/trust/../keys'], ['trust/sub/../keys']])(
    'keys dir %j is rejected by the path traversal pattern',
    (keysdir) => {
      configuration.ddEnvVars.DD_SECURITY_COSIGN_KEYSDIR = keysdir;

      expect(() => configuration.getCosignTrustPolicyConfiguration()).toThrow(/no path traversal/);
      expect(() => configuration.getSecurityConfiguration()).toThrow(/no path traversal/);
    },
  );

  test('keys dir may be explicitly empty', () => {
    configuration.ddEnvVars.DD_SECURITY_COSIGN_KEYSDIR = '';

    expect(configuration.getCosignTrustPolicyConfiguration().keysDir).toBe('');
  });

  test.each([
    ['verify', 'verify'],
    ['VERIFY', 'verify'],
    ['skip', 'skip'],
  ])('unconfigured mode %s resolves to %s', (input, expected) => {
    configuration.ddEnvVars.DD_SECURITY_COSIGN_UNCONFIGURED = input;

    expect(configuration.getCosignTrustPolicyConfiguration().unconfigured).toBe(expected);
    expect(() => configuration.getSecurityConfiguration()).not.toThrow();
  });
});

describe('getNotificationAlertsConfiguration empty values', () => {
  test('accepts explicitly empty quiet hours schedule and rules', () => {
    configuration.ddEnvVars.DD_ALERTS_QUIETHOURS_SCHEDULE = '';
    configuration.ddEnvVars.DD_ALERTS_QUIETHOURS_RULES = '';

    expect(configuration.getNotificationAlertsConfiguration().quiethours).toStrictEqual({
      schedule: '',
      tz: 'UTC',
      rules: '',
      exempt: 'security-alert,update-failed',
    });
  });
});

describe('DD_PUBLIC_URL handling', () => {
  beforeEach(() => {
    delete configuration.ddEnvVars.DD_PUBLIC_URL;
    delete configuration.ddEnvVars.DD_SERVER_BASEPATH;
  });

  test('surrounding whitespace, including tabs and newlines, is trimmed', () => {
    configuration.ddEnvVars.DD_PUBLIC_URL = '\thttps://drydock.example.com\n';

    expect(configuration.getConfiguredPublicUrl()).toBe('https://drydock.example.com');
  });

  test('a request protocol that is not a string is not used to infer the public URL', () => {
    const req = {
      protocol: { toString: () => 'https' },
      hostname: 'drydock.example.com',
    } as unknown as Parameters<typeof configuration.getPublicUrl>[0];

    expect(configuration.getPublicUrl(req)).toBe('/');
  });
});
