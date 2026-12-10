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
  workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dd-cosign-mutants-')));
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
    imageLabels?: Record<string, string> | undefined | null | 'throw';
    policy?: Partial<CosignPolicySettings>;
  } = {},
) {
  const readImageLabels = vi.fn(async () => {
    if (overrides.imageLabels === 'throw') {
      throw new Error('inspect failed');
    }
    return 'imageLabels' in overrides ? overrides.imageLabels : {};
  });
  return resolveCosignPolicy({
    containerName: 'web',
    containerLabels,
    readImageLabels: readImageLabels as () => Promise<Record<string, string> | undefined>,
    global: { ...EMPTY_GLOBAL },
    policy: { ...BASE_POLICY, ...overrides.policy },
  });
}

describe('hasCosignLabels', () => {
  test('is false for an empty label set and for null', () => {
    expect(hasCosignLabels({})).toBe(false);
    expect(hasCosignLabels(null as unknown as undefined)).toBe(false);
  });

  test('is true when any single label is a cosign label among unrelated ones', () => {
    expect(hasCosignLabels({ 'dd.watch': 'true', [COSIGN_ISSUER_LABEL]: 'x' })).toBe(true);
  });

  test('is false when no label is a cosign label', () => {
    expect(hasCosignLabels({ 'dd.watch': 'true', 'com.example': 'y' })).toBe(false);
  });
});

describe('unreadable image fails closed', () => {
  test.each([
    ['undefined', undefined],
    ['null', null],
    ['a rejected inspect', 'throw' as const],
  ])('a trust label is refused when the image labels are %s', async (_name, imageLabels) => {
    const decision = await run({ [COSIGN_IDENTITY_LABEL]: 'me@example.com' }, { imageLabels });
    expect(decision).toEqual({
      action: 'error',
      error: `${COSIGN_LABEL}* labels could not be attributed because the image could not be inspected`,
      warnings: [
        `Ignoring ${COSIGN_LABEL}* labels on container web: the image it was created from could not be inspected, so it could not be established that the labels are yours. Set them with DD_SECURITY_COSIGN_* globals instead.`,
      ],
    });
  });

  test('a lone off label is ignored rather than honoured when the image is unreadable', async () => {
    const decision = await run({ [COSIGN_LABEL]: 'off' }, { imageLabels: null });
    expect(decision.action).toBe('verify');
  });
});

describe('label value validation', () => {
  test('a value of exactly the maximum length is accepted', async () => {
    const decision = await run({ [COSIGN_IDENTITY_LABEL]: 'a'.repeat(1024) });
    expect(decision.action).toBe('verify');
  });

  test('one character over the maximum is rejected with the exact message', async () => {
    const decision = await run({ [COSIGN_ISSUER_LABEL]: 'a'.repeat(1025) });
    expect(decision).toEqual({
      action: 'error',
      error: `${COSIGN_ISSUER_LABEL} is longer than 1024 characters`,
      warnings: [],
    });
  });

  test('control characters are rejected with the exact message', async () => {
    const decision = await run({ [COSIGN_IDENTITY_LABEL]: 'me\u0007x' });
    expect(decision).toMatchObject({
      action: 'error',
      error: `${COSIGN_IDENTITY_LABEL} contains control characters`,
    });
  });
});

describe('conflicting trust labels', () => {
  test('identity and identity-regexp together are refused with the exact message', async () => {
    const decision = await run({
      [COSIGN_IDENTITY_LABEL]: 'a',
      [COSIGN_IDENTITY_REGEXP_LABEL]: '.*',
    });
    expect(decision).toMatchObject({
      action: 'error',
      error: `${COSIGN_IDENTITY_LABEL} and ${COSIGN_IDENTITY_REGEXP_LABEL} cannot both be set`,
    });
  });

  test('issuer and issuer-regexp together are refused with the exact message', async () => {
    const decision = await run({
      [COSIGN_ISSUER_LABEL]: 'a',
      [COSIGN_ISSUER_REGEXP_LABEL]: '.*',
    });
    expect(decision).toMatchObject({
      action: 'error',
      error: `${COSIGN_ISSUER_LABEL} and ${COSIGN_ISSUER_REGEXP_LABEL} cannot both be set`,
    });
  });

  test.each([
    COSIGN_IDENTITY_LABEL,
    COSIGN_IDENTITY_REGEXP_LABEL,
    COSIGN_ISSUER_LABEL,
    COSIGN_ISSUER_REGEXP_LABEL,
  ])('a key cannot be combined with %s', async (other) => {
    const decision = await run(
      { [COSIGN_KEY_LABEL]: 'acme.pub', [other]: 'x' },
      { policy: { keysDir } },
    );
    expect(decision).toMatchObject({
      action: 'error',
      error: `${COSIGN_KEY_LABEL} cannot be combined with an identity or issuer label`,
    });
  });

  test('an invalid regular expression is refused with the exact message', async () => {
    const decision = await run({ [COSIGN_ISSUER_REGEXP_LABEL]: '(' });
    expect(decision).toMatchObject({
      action: 'error',
      error: `${COSIGN_ISSUER_REGEXP_LABEL} is not a valid regular expression`,
    });
  });
});

describe('the "off" label warning', () => {
  test('quotes at most the first 64 characters of an unrecognised value', async () => {
    const value = `${'a'.repeat(64)}TAIL`;
    const decision = await run({ [COSIGN_LABEL]: value });
    expect(decision.warnings).toEqual([
      `Ignoring ${COSIGN_LABEL}=${JSON.stringify('a'.repeat(64))} on container web: only "off" is recognised.`,
    ]);
  });
});

describe('key label resolution', () => {
  test('requires a keys directory, with the exact message', async () => {
    const decision = await run({ [COSIGN_KEY_LABEL]: 'acme.pub' }, { policy: { keysDir: '' } });
    expect(decision).toEqual({
      action: 'error',
      error: `${COSIGN_KEY_LABEL} requires DD_SECURITY_COSIGN_KEYSDIR to be set`,
      warnings: [],
    });
  });

  const PATH_ERROR = `${COSIGN_KEY_LABEL} must be a relative path inside DD_SECURITY_COSIGN_KEYSDIR without ".." segments`;

  test('an absolute path is refused even when it points inside the keys directory', async () => {
    const decision = await run(
      { [COSIGN_KEY_LABEL]: path.join(keysDir, 'acme.pub') },
      { policy: { keysDir } },
    );
    expect(decision).toMatchObject({ action: 'error', error: PATH_ERROR });
  });

  test('a backslash is refused even when such a file exists inside the keys directory', async () => {
    fs.writeFileSync(path.join(keysDir, 'a\\b.pub'), 'PUBLIC KEY');
    const decision = await run({ [COSIGN_KEY_LABEL]: 'a\\b.pub' }, { policy: { keysDir } });
    expect(decision).toMatchObject({ action: 'error', error: PATH_ERROR });
  });

  test('a .. segment is refused even when it resolves back inside the keys directory', async () => {
    fs.mkdirSync(path.join(keysDir, 'sub'));
    const decision = await run({ [COSIGN_KEY_LABEL]: 'sub/../acme.pub' }, { policy: { keysDir } });
    expect(decision).toMatchObject({ action: 'error', error: PATH_ERROR });
  });

  test('a key name that merely contains dots is fine', async () => {
    fs.writeFileSync(path.join(keysDir, 'acme..pub'), 'PUBLIC KEY');
    const decision = await run({ [COSIGN_KEY_LABEL]: 'acme..pub' }, { policy: { keysDir } });
    expect(decision.action).toBe('verify');
  });

  test('a symlink leaving the keys directory is refused with the exact message', async () => {
    const outside = path.join(workDir, 'outside.pub');
    fs.writeFileSync(outside, 'PUBLIC KEY');
    fs.symlinkSync(outside, path.join(keysDir, 'escape.pub'));
    const decision = await run({ [COSIGN_KEY_LABEL]: 'escape.pub' }, { policy: { keysDir } });
    expect(decision).toEqual({
      action: 'error',
      error: `${COSIGN_KEY_LABEL} must stay inside DD_SECURITY_COSIGN_KEYSDIR`,
      warnings: [],
    });
  });

  test('a directory is refused with the exact message', async () => {
    fs.mkdirSync(path.join(keysDir, 'dir'));
    const decision = await run({ [COSIGN_KEY_LABEL]: 'dir' }, { policy: { keysDir } });
    expect(decision).toEqual({
      action: 'error',
      error: `${COSIGN_KEY_LABEL} must reference a regular file`,
      warnings: [],
    });
  });

  test('a key of exactly the size limit is accepted', async () => {
    fs.writeFileSync(path.join(keysDir, 'edge.pub'), Buffer.alloc(64 * 1024, 0x61));
    const decision = await run({ [COSIGN_KEY_LABEL]: 'edge.pub' }, { policy: { keysDir } });
    expect(decision).toMatchObject({
      action: 'verify',
      material: { key: path.join(keysDir, 'edge.pub') },
    });
  });

  test('a key one byte over the size limit is refused with the exact message', async () => {
    fs.writeFileSync(path.join(keysDir, 'big.pub'), Buffer.alloc(64 * 1024 + 1, 0x61));
    const decision = await run({ [COSIGN_KEY_LABEL]: 'big.pub' }, { policy: { keysDir } });
    expect(decision).toEqual({
      action: 'error',
      error: `${COSIGN_KEY_LABEL} file is larger than 65536 bytes`,
      warnings: [],
    });
  });

  test('a missing file is refused with the exact message', async () => {
    const decision = await run({ [COSIGN_KEY_LABEL]: 'missing.pub' }, { policy: { keysDir } });
    expect(decision).toEqual({
      action: 'error',
      error: `${COSIGN_KEY_LABEL} does not reference an existing file inside DD_SECURITY_COSIGN_KEYSDIR`,
      warnings: [],
    });
  });
});
