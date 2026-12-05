import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  COSIGN_IDENTITY_LABEL,
  COSIGN_IDENTITY_REGEXP_LABEL,
  COSIGN_ISSUER_LABEL,
  COSIGN_ISSUER_REGEXP_LABEL,
  COSIGN_KEY_LABEL,
  COSIGN_LABEL,
  type CosignPolicySettings,
  hasCosignLabels,
  isCosignLabelKey,
  resolveCosignPolicy,
} from './cosign-policy.js';

const EMPTY_GLOBAL = { key: '', identity: '', issuer: '' };
const BASE_POLICY: CosignPolicySettings = {
  identityRegexp: '',
  issuerRegexp: '',
  unconfigured: 'verify',
  keysDir: '',
};

let workDir: string;
let keysDir: string;

beforeEach(() => {
  workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dd-cosign-policy-')));
  keysDir = path.join(workDir, 'keys');
  fs.mkdirSync(keysDir);
  fs.writeFileSync(path.join(keysDir, 'acme.pub'), 'PUBLIC KEY');
});

afterEach(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

function run(
  containerLabels: Record<string, string> | undefined,
  overrides: {
    imageLabels?: Record<string, string> | undefined | 'throw';
    global?: Partial<typeof EMPTY_GLOBAL>;
    policy?: Partial<CosignPolicySettings>;
  } = {},
) {
  const readImageLabels = vi.fn(async () => {
    if (overrides.imageLabels === 'throw') {
      throw new Error('inspect failed');
    }
    return 'imageLabels' in overrides ? overrides.imageLabels : {};
  });
  const promise = resolveCosignPolicy({
    containerName: 'web',
    containerLabels,
    readImageLabels: readImageLabels as () => Promise<Record<string, string> | undefined>,
    global: { ...EMPTY_GLOBAL, ...overrides.global },
    policy: { ...BASE_POLICY, ...overrides.policy },
  });
  return { promise, readImageLabels };
}

describe('isCosignLabelKey', () => {
  test('matches the bare label and its children only', () => {
    expect(isCosignLabelKey('dd.security.cosign')).toBe(true);
    expect(isCosignLabelKey('dd.security.cosign.identity-regexp')).toBe(true);
    expect(isCosignLabelKey('dd.security.cosign.key')).toBe(true);
    expect(isCosignLabelKey('dd.security.cosignx')).toBe(false);
    expect(isCosignLabelKey('dd.security.gate')).toBe(false);
  });
});

describe('hasCosignLabels', () => {
  test('detects the bare label and every dotted label', () => {
    expect(hasCosignLabels({ [COSIGN_LABEL]: 'off' })).toBe(true);
    expect(hasCosignLabels({ [COSIGN_KEY_LABEL]: 'a.pub' })).toBe(true);
    expect(hasCosignLabels({ 'dd.security.cosignish': 'x' })).toBe(false);
    expect(hasCosignLabels({ 'dd.security.gate': 'off' })).toBe(false);
    expect(hasCosignLabels(undefined)).toBe(false);
  });
});

describe('label trust', () => {
  test('never reads image labels when the container has no cosign label', async () => {
    const { promise, readImageLabels } = run({ 'dd.watch': 'true' }, { global: { key: 'k' } });
    const decision = await promise;
    expect(readImageLabels).not.toHaveBeenCalled();
    expect(decision).toMatchObject({ action: 'verify', material: { key: 'k' } });
  });

  test('ignores labels baked into the image with the same value', async () => {
    const labels = { [COSIGN_LABEL]: 'off', [COSIGN_IDENTITY_LABEL]: 'evil@example.com' };
    const { promise } = run(labels, {
      imageLabels: { ...labels },
      global: { identity: 'me@example.com' },
    });
    const decision = await promise;
    expect(decision.action).toBe('verify');
    if (decision.action === 'verify') {
      expect(decision.material.identity).toBe('me@example.com');
    }
    expect(decision.warnings).toHaveLength(2);
    expect(decision.warnings[0]).toContain('comes from the image');
  });

  test('honours a label the image carries with a different value', async () => {
    const { promise } = run(
      { [COSIGN_IDENTITY_LABEL]: 'mine@example.com' },
      { imageLabels: { [COSIGN_IDENTITY_LABEL]: 'theirs@example.com' } },
    );
    const decision = await promise;
    expect(decision).toMatchObject({
      action: 'verify',
      material: { identity: 'mine@example.com' },
    });
  });

  test('ignores a lone dd.security.cosign=off when the image cannot be read', async () => {
    for (const imageLabels of [undefined, 'throw' as const]) {
      const { promise } = run(
        { [COSIGN_LABEL]: 'off' },
        { imageLabels, global: { key: 'global.pub' } },
      );
      const decision = await promise;
      expect(decision).toMatchObject({ action: 'verify', material: { key: 'global.pub' } });
      expect(decision.warnings[0]).toContain('could not be inspected');
    }
  });

  test.each(['verify', 'warn', 'skip'] as const)(
    'fails closed on a trust label when the image cannot be read (unconfigured=%s)',
    async (unconfigured) => {
      for (const label of [
        COSIGN_IDENTITY_LABEL,
        COSIGN_IDENTITY_REGEXP_LABEL,
        COSIGN_ISSUER_LABEL,
        COSIGN_ISSUER_REGEXP_LABEL,
        COSIGN_KEY_LABEL,
      ]) {
        for (const imageLabels of [undefined, 'throw' as const]) {
          const { promise } = run(
            { [label]: 'x', [COSIGN_LABEL]: 'off' },
            { imageLabels, policy: { unconfigured } },
          );
          const decision = await promise;
          expect(decision.action).toBe('error');
          if (decision.action === 'error') {
            expect(decision.error).toContain('could not be inspected');
          }
        }
      }
    },
  );

  test('coerces a non-string label value', async () => {
    const { promise } = run(
      { [COSIGN_IDENTITY_LABEL]: 42 as unknown as string },
      { imageLabels: {} },
    );
    expect(await promise).toMatchObject({ action: 'verify', material: { identity: '42' } });
  });
});

describe('dd.security.cosign=off', () => {
  test('skips with label-off, case-insensitively', async () => {
    const decision = await run({ [COSIGN_LABEL]: ' OFF ' }).promise;
    expect(decision).toMatchObject({ action: 'skip', reason: 'label-off' });
    if (decision.action === 'skip') {
      expect(decision.details).toContain('dd.security.cosign=off');
    }
  });

  test('ignores any other value with a warning', async () => {
    const decision = await run({ [COSIGN_LABEL]: 'on' }, { global: { key: 'k' } }).promise;
    expect(decision.action).toBe('verify');
    expect(decision.warnings.join(' ')).toContain('only "off" is recognised');
  });
});

describe('label validation fails closed', () => {
  const cases: Array<[string, Record<string, string>]> = [
    [
      'identity with identity-regexp',
      { [COSIGN_IDENTITY_LABEL]: 'a', [COSIGN_IDENTITY_REGEXP_LABEL]: '.*' },
    ],
    [
      'issuer with issuer-regexp',
      { [COSIGN_ISSUER_LABEL]: 'a', [COSIGN_ISSUER_REGEXP_LABEL]: '.*' },
    ],
    ['key with identity', { [COSIGN_KEY_LABEL]: 'acme.pub', [COSIGN_IDENTITY_LABEL]: 'a' }],
    [
      'key with issuer-regexp',
      { [COSIGN_KEY_LABEL]: 'acme.pub', [COSIGN_ISSUER_REGEXP_LABEL]: '.*' },
    ],
    ['overlong value', { [COSIGN_IDENTITY_LABEL]: 'a'.repeat(1025) }],
    ['control characters', { [COSIGN_IDENTITY_LABEL]: 'a\nb' }],
    ['uncompilable regexp', { [COSIGN_IDENTITY_REGEXP_LABEL]: '(?=lookahead)' }],
  ];

  test.each(cases)('%s is an error', async (_name, labels) => {
    const decision = await run(labels, {
      global: { key: 'global.pub' },
      policy: { keysDir },
    }).promise;
    expect(decision.action).toBe('error');
  });

  test('empty values count as unset', async () => {
    const decision = await run(
      { [COSIGN_IDENTITY_LABEL]: '', [COSIGN_IDENTITY_REGEXP_LABEL]: 'a.*' },
      {},
    ).promise;
    expect(decision).toMatchObject({
      action: 'verify',
      material: { identity: '', identityRegexp: 'a.*' },
    });
  });
});

describe('key label', () => {
  test('requires a keys directory', async () => {
    const decision = await run({ [COSIGN_KEY_LABEL]: 'acme.pub' }).promise;
    expect(decision).toMatchObject({ action: 'error' });
    if (decision.action === 'error') {
      expect(decision.error).toContain('DD_SECURITY_COSIGN_KEYSDIR');
    }
  });

  test('resolves a key inside the directory to its real path and drops identity globals', async () => {
    const decision = await run(
      { [COSIGN_KEY_LABEL]: 'acme.pub' },
      {
        policy: { keysDir, identityRegexp: 'x.*', issuerRegexp: 'y.*' },
        global: { identity: 'me', issuer: 'iss', key: 'global.pub' },
      },
    ).promise;
    expect(decision).toEqual({
      action: 'verify',
      material: {
        key: path.join(keysDir, 'acme.pub'),
        identity: '',
        identityRegexp: '',
        issuer: '',
        issuerRegexp: '',
      },
      warnings: [],
    });
  });

  test.each([
    ['dotdot', '../outside.pub'],
    ['embedded dotdot', 'sub/../../outside.pub'],
    ['absolute', '/etc/passwd'],
    ['backslash', 'sub\\acme.pub'],
    ['missing file', 'nope.pub'],
  ])('rejects %s', async (_name, value) => {
    fs.writeFileSync(path.join(workDir, 'outside.pub'), 'x');
    const decision = await run({ [COSIGN_KEY_LABEL]: value }, { policy: { keysDir } }).promise;
    expect(decision.action).toBe('error');
  });

  test('rejects a symlink that points outside the directory', async () => {
    fs.writeFileSync(path.join(workDir, 'outside.pub'), 'x');
    fs.symlinkSync(path.join(workDir, 'outside.pub'), path.join(keysDir, 'link.pub'));
    const decision = await run({ [COSIGN_KEY_LABEL]: 'link.pub' }, { policy: { keysDir } }).promise;
    expect(decision.action).toBe('error');
    if (decision.action === 'error') {
      expect(decision.error).toContain('must stay inside');
    }
  });

  test('accepts a symlinked keys directory', async () => {
    const linked = path.join(workDir, 'linked-keys');
    fs.symlinkSync(keysDir, linked);
    const decision = await run({ [COSIGN_KEY_LABEL]: 'acme.pub' }, { policy: { keysDir: linked } })
      .promise;
    expect(decision).toMatchObject({
      action: 'verify',
      material: { key: path.join(keysDir, 'acme.pub') },
    });
  });

  test('rejects a directory and an oversize key', async () => {
    fs.mkdirSync(path.join(keysDir, 'sub'));
    fs.writeFileSync(path.join(keysDir, 'big.pub'), Buffer.alloc(64 * 1024 + 1));
    for (const value of ['sub', 'big.pub']) {
      const decision = await run({ [COSIGN_KEY_LABEL]: value }, { policy: { keysDir } }).promise;
      expect(decision.action).toBe('error');
    }
  });
});

describe('keyless labels', () => {
  test('identity label drops the global key and inherits the global issuer', async () => {
    const decision = await run(
      { [COSIGN_IDENTITY_LABEL]: 'ci@acme.example' },
      { global: { key: 'global.pub', identity: 'old', issuer: 'https://issuer.example' } },
    ).promise;
    expect(decision).toMatchObject({
      action: 'verify',
      material: {
        key: '',
        identity: 'ci@acme.example',
        identityRegexp: '',
        issuer: 'https://issuer.example',
        issuerRegexp: '',
      },
    });
  });

  test('identity-regexp label replaces the global identity pair and keeps the issuer regexp', async () => {
    const decision = await run(
      { [COSIGN_IDENTITY_REGEXP_LABEL]: '^https://github.com/acme/.*$' },
      { global: { identity: 'old' }, policy: { issuerRegexp: '^https://.*$' } },
    ).promise;
    expect(decision).toMatchObject({
      action: 'verify',
      material: {
        identity: '',
        identityRegexp: '^https://github.com/acme/.*$',
        issuer: '',
        issuerRegexp: '^https://.*$',
      },
    });
  });

  test('issuer label replaces the global issuer regexp', async () => {
    const decision = await run(
      { [COSIGN_ISSUER_LABEL]: 'https://accounts.example' },
      { policy: { issuerRegexp: 'x.*', identityRegexp: 'id.*' } },
    ).promise;
    expect(decision).toMatchObject({
      action: 'verify',
      material: {
        issuer: 'https://accounts.example',
        issuerRegexp: '',
        identityRegexp: 'id.*',
      },
    });
  });
});

describe('globals and unconfigured policy', () => {
  test('uses the globals including both regexps when no labels are set', async () => {
    const decision = await run(undefined, {
      global: { key: 'k', identity: 'i', issuer: 'u' },
      policy: { identityRegexp: 'ir', issuerRegexp: 'ur' },
    }).promise;
    expect(decision).toEqual({
      action: 'verify',
      material: { key: 'k', identity: 'i', identityRegexp: 'ir', issuer: 'u', issuerRegexp: 'ur' },
      warnings: [],
    });
  });

  test('verify keeps today behaviour with empty material', async () => {
    const decision = await run(undefined).promise;
    expect(decision).toMatchObject({
      action: 'verify',
      material: { key: '', identity: '', identityRegexp: '', issuer: '', issuerRegexp: '' },
    });
  });

  test('warn and skip return distinct skip reasons', async () => {
    const warn = await run(undefined, { policy: { unconfigured: 'warn' } }).promise;
    const skip = await run(undefined, { policy: { unconfigured: 'skip' } }).promise;
    expect(warn).toMatchObject({ action: 'skip', reason: 'unconfigured-warn' });
    expect(skip).toMatchObject({ action: 'skip', reason: 'unconfigured-skip' });
    if (warn.action === 'skip') {
      expect(warn.details).toContain('DD_SECURITY_COSIGN_UNCONFIGURED=warn');
    }
  });

  test('a configured container is verified even when unconfigured=skip', async () => {
    const decision = await run(
      { [COSIGN_IDENTITY_LABEL]: 'a' },
      { policy: { unconfigured: 'skip' } },
    ).promise;
    expect(decision.action).toBe('verify');
  });
});
