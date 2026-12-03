import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as configuration from './index.js';

const KEYS = [
  'DD_SECURITY_COSIGN_IDENTITY',
  'DD_SECURITY_COSIGN_IDENTITYREGEXP',
  'DD_SECURITY_COSIGN_ISSUER',
  'DD_SECURITY_COSIGN_ISSUERREGEXP',
  'DD_SECURITY_COSIGN_UNCONFIGURED',
  'DD_SECURITY_COSIGN_KEYSDIR',
] as const;

let workDir: string;

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-cosign-cfg-'));
});

afterEach(() => {
  KEYS.forEach((key) => delete configuration.ddEnvVars[key]);
  fs.rmSync(workDir, { recursive: true, force: true });
});

describe('getCosignTrustPolicyConfiguration', () => {
  test('defaults', () => {
    expect(configuration.getCosignTrustPolicyConfiguration()).toEqual({
      identityRegexp: '',
      issuerRegexp: '',
      unconfigured: 'verify',
      keysDir: '',
    });
  });

  test('reads every setting and resolves the keys directory', () => {
    configuration.ddEnvVars.DD_SECURITY_COSIGN_IDENTITYREGEXP = '^ci@acme\\.example$';
    configuration.ddEnvVars.DD_SECURITY_COSIGN_ISSUERREGEXP = '^https://.*$';
    configuration.ddEnvVars.DD_SECURITY_COSIGN_UNCONFIGURED = 'WARN';
    configuration.ddEnvVars.DD_SECURITY_COSIGN_KEYSDIR = workDir;

    expect(configuration.getCosignTrustPolicyConfiguration()).toEqual({
      identityRegexp: '^ci@acme\\.example$',
      issuerRegexp: '^https://.*$',
      unconfigured: 'warn',
      keysDir: workDir,
    });
  });

  test.each([
    ['DD_SECURITY_COSIGN_IDENTITY', 'DD_SECURITY_COSIGN_IDENTITYREGEXP', 'a', 'b.*'],
    ['DD_SECURITY_COSIGN_ISSUER', 'DD_SECURITY_COSIGN_ISSUERREGEXP', 'a', 'b.*'],
  ])('rejects %s together with %s', (plain, regexp, plainValue, regexpValue) => {
    configuration.ddEnvVars[plain] = plainValue;
    configuration.ddEnvVars[regexp] = regexpValue;
    expect(() => configuration.getCosignTrustPolicyConfiguration()).toThrow(regexp);
    expect(() => configuration.getSecurityConfiguration()).toThrow(regexp);
  });

  test.each(['DD_SECURITY_COSIGN_IDENTITYREGEXP', 'DD_SECURITY_COSIGN_ISSUERREGEXP'])(
    'rejects an uncompilable %s',
    (name) => {
      configuration.ddEnvVars[name] = '(?=lookahead)';
      expect(() => configuration.getCosignTrustPolicyConfiguration()).toThrow(name);
      expect(() => configuration.getSecurityConfiguration()).toThrow(name);
    },
  );

  test('rejects an unknown unconfigured mode', () => {
    configuration.ddEnvVars.DD_SECURITY_COSIGN_UNCONFIGURED = 'maybe';
    expect(() => configuration.getCosignTrustPolicyConfiguration()).toThrow();
  });

  test('rejects a keys directory that does not exist or is a file', () => {
    configuration.ddEnvVars.DD_SECURITY_COSIGN_KEYSDIR = path.join(workDir, 'missing');
    expect(() => configuration.getCosignTrustPolicyConfiguration()).toThrow(
      'DD_SECURITY_COSIGN_KEYSDIR must reference an existing directory',
    );
    const file = path.join(workDir, 'file');
    fs.writeFileSync(file, 'x');
    configuration.ddEnvVars.DD_SECURITY_COSIGN_KEYSDIR = file;
    expect(() => configuration.getSecurityConfiguration()).toThrow(
      'DD_SECURITY_COSIGN_KEYSDIR must reference an existing directory',
    );
  });

  test('rejects path traversal in the keys directory', () => {
    configuration.ddEnvVars.DD_SECURITY_COSIGN_KEYSDIR = `${workDir}/../etc`;
    expect(() => configuration.getCosignTrustPolicyConfiguration()).toThrow();
  });
});

describe('getSecurityConfiguration shape', () => {
  test('does not expose the trust policy settings', () => {
    configuration.ddEnvVars.DD_SECURITY_COSIGN_IDENTITYREGEXP = 'a.*';
    configuration.ddEnvVars.DD_SECURITY_COSIGN_UNCONFIGURED = 'skip';
    const cosign = configuration.getSecurityConfiguration().signature.cosign;
    expect(Object.keys(cosign).sort()).toEqual(
      ['command', 'commandExplicit', 'identity', 'issuer', 'key', 'timeout', 'workerImage'].sort(),
    );
  });
});
