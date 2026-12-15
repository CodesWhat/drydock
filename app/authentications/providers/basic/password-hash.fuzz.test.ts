import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import { hashPassword, normalizeHash, parseArgon2Hash, verifyPassword } from './password-hash.js';

const MIN_MEMORY = 19456;
const MAX_MEMORY = 1048576;
const MIN_PASSES = 2;
const MAX_PASSES = 100;
const MIN_PARALLELISM = 1;
const MAX_PARALLELISM = 16;

const memoryArb = fc.integer({ min: MIN_MEMORY, max: MAX_MEMORY });
const passesArb = fc.integer({ min: MIN_PASSES, max: MAX_PASSES });
const parallelismArb = fc.integer({ min: MIN_PARALLELISM, max: MAX_PARALLELISM });
const saltArb = fc.uint8Array({ minLength: 16, maxLength: 64 }).map((b) => Buffer.from(b));
const tagArb = fc.uint8Array({ minLength: 32, maxLength: 96 }).map((b) => Buffer.from(b));

const unpadded = (b: Buffer) => b.toString('base64').replaceAll('=', '');
const urlSafe = (b: Buffer) => b.toString('base64url');

interface Parts {
  m: number;
  t: number;
  p: number;
  salt: Buffer;
  hash: Buffer;
}

const partsArb: fc.Arbitrary<Parts> = fc.record({
  m: memoryArb,
  t: passesArb,
  p: parallelismArb,
  salt: saltArb,
  hash: tagArb,
});

function phc(parts: Parts, order: string[] = ['m', 't', 'p']): string {
  const values: Record<string, number> = { m: parts.m, t: parts.t, p: parts.p };
  const params = order.map((key) => `${key}=${values[key]}`).join(',');
  return `$argon2id$v=19$${params}$${unpadded(parts.salt)}$${unpadded(parts.hash)}`;
}

function drydock(parts: Parts): string {
  return `argon2id$${parts.m}$${parts.t}$${parts.p}$${unpadded(parts.salt)}$${unpadded(parts.hash)}`;
}

function expectParsed(parsed: ReturnType<typeof parseArgon2Hash>, parts: Parts) {
  expect(parsed).toBeDefined();
  expect(parsed?.memory).toBe(parts.m);
  expect(parsed?.passes).toBe(parts.t);
  expect(parsed?.parallelism).toBe(parts.p);
  expect(parsed?.salt.equals(parts.salt)).toBe(true);
  expect(parsed?.hash.equals(parts.hash)).toBe(true);
}

const orders = fc.constantFrom(
  ['m', 't', 'p'],
  ['m', 'p', 't'],
  ['t', 'm', 'p'],
  ['t', 'p', 'm'],
  ['p', 'm', 't'],
  ['p', 't', 'm'],
);

describe('parseArgon2Hash fuzz tests', () => {
  fcTest.prop([fc.string({ unit: 'binary', maxLength: 300 })])(
    'never throws on arbitrary strings',
    (raw) => {
      const parsed = parseArgon2Hash(raw);
      if (parsed !== undefined) {
        expect(parsed.salt.length).toBeGreaterThanOrEqual(16);
        expect(parsed.hash.length).toBeGreaterThanOrEqual(32);
      }
    },
  );

  fcTest.prop([
    fc
      .array(
        fc.constantFrom(
          '$',
          'argon2id',
          'v=19',
          'm=',
          'p=',
          't=',
          ',',
          '=',
          '19456',
          '2',
          '1',
          'AAAA',
          '+',
          '/',
          '-',
          '_',
        ),
        { maxLength: 40 },
      )
      .map((chunks) => chunks.join('')),
  ])('never throws on strings built from hash fragments', (raw) => {
    expect(() => parseArgon2Hash(raw)).not.toThrow();
  });

  fcTest.prop([partsArb])('a PHC hash parses back to the parameters it was built from', (parts) => {
    expectParsed(parseArgon2Hash(phc(parts)), parts);
  });

  fcTest.prop([partsArb])(
    'a Drydock-form hash parses back to the parameters it was built from',
    (parts) => {
      expectParsed(parseArgon2Hash(drydock(parts)), parts);
    },
  );

  fcTest.prop([partsArb, orders])(
    'PHC parameter order does not change the result',
    (parts, order) => {
      expect(parseArgon2Hash(phc(parts, order))).toEqual(parseArgon2Hash(phc(parts)));
      expectParsed(parseArgon2Hash(phc(parts, order)), parts);
    },
  );

  fcTest.prop([partsArb, fc.constantFrom('padded', 'url')])(
    'padded and url-safe base64 decode to the same bytes',
    (parts, variant) => {
      const enc = variant === 'padded' ? (b: Buffer) => b.toString('base64') : urlSafe;
      const raw = `$argon2id$v=19$m=${parts.m},t=${parts.t},p=${parts.p}$${enc(parts.salt)}$${enc(parts.hash)}`;
      expectParsed(parseArgon2Hash(raw), parts);
    },
  );

  fcTest.prop([
    partsArb,
    fc.stringMatching(/^[ \t\r\n]{0,5}$/),
    fc.stringMatching(/^[ \t\r\n]{0,5}$/),
  ])('surrounding whitespace is ignored', (parts, lead, trail) => {
    expectParsed(parseArgon2Hash(`${lead}${phc(parts)}${trail}`), parts);
    expect(normalizeHash(`${lead}x${trail}`)).toBe('x');
  });

  fcTest.prop([
    partsArb,
    fc.constantFrom('m', 't', 'p'),
    fc.boolean(),
    fc.integer({ min: 1, max: 1_000_000_000 }),
  ])('parameters outside the bounds always reject', (parts, key, below, delta) => {
    const bounds = {
      m: [MIN_MEMORY, MAX_MEMORY],
      t: [MIN_PASSES, MAX_PASSES],
      p: [MIN_PARALLELISM, MAX_PARALLELISM],
    } as const;
    const [min, max] = bounds[key];
    const bad = below ? min - 1 - (delta % min) : max + delta;
    const mutated = { ...parts, [key]: bad } as Parts;
    expect(bad < min || bad > max).toBe(true);
    expect(parseArgon2Hash(phc(mutated))).toBeUndefined();
    expect(parseArgon2Hash(drydock(mutated))).toBeUndefined();
  });

  fcTest.prop([
    partsArb,
    fc.constantFrom('m', 't', 'p'),
    fc.constantFrom('', '-1', '1.5', '1e3', '0x10', 'abc', ' 5', '+5', '٣'),
  ])('non-digit parameter values reject', (parts, key, value) => {
    const values: Record<string, string> = { m: `${parts.m}`, t: `${parts.t}`, p: `${parts.p}` };
    values[key] = value;
    const raw = `$argon2id$v=19$m=${values.m},t=${values.t},p=${values.p}$${unpadded(parts.salt)}$${unpadded(parts.hash)}`;
    expect(parseArgon2Hash(raw)).toBeUndefined();
    const dd = `argon2id$${values.m}$${values.t}$${values.p}$${unpadded(parts.salt)}$${unpadded(parts.hash)}`;
    expect(parseArgon2Hash(dd)).toBeUndefined();
  });

  fcTest.prop([
    partsArb,
    fc.constantFrom('m', 't', 'p'),
    fc.constantFrom('missing', 'duplicate', 'unknown'),
  ])('missing, duplicated or unknown PHC keys reject', (parts, key, fault) => {
    const all = [`m=${parts.m}`, `t=${parts.t}`, `p=${parts.p}`];
    let entries: string[];
    if (fault === 'missing') {
      entries = all.filter((entry) => !entry.startsWith(`${key}=`));
    } else if (fault === 'duplicate') {
      entries = [...all, all.find((entry) => entry.startsWith(`${key}=`)) as string];
    } else {
      entries = [...all, 'x=1'];
    }
    const raw = `$argon2id$v=19$${entries.join(',')}$${unpadded(parts.salt)}$${unpadded(parts.hash)}`;
    expect(parseArgon2Hash(raw)).toBeUndefined();
  });

  fcTest.prop([
    partsArb,
    fc.constantFrom('salt', 'hash'),
    fc.constantFrom('!', '*', '.', 'é', 'A=A', '===='),
  ])('bad base64 rejects', (parts, field, junk) => {
    const salt = field === 'salt' ? `${unpadded(parts.salt)}${junk}` : unpadded(parts.salt);
    const hash = field === 'hash' ? `${unpadded(parts.hash)}${junk}` : unpadded(parts.hash);
    expect(
      parseArgon2Hash(`$argon2id$v=19$m=${parts.m},t=${parts.t},p=${parts.p}$${salt}$${hash}`),
    ).toBeUndefined();
  });

  fcTest.prop([partsArb, fc.constantFrom('salt', 'hash')])(
    'a salt under 16 bytes or a hash under 32 bytes rejects',
    (parts, field) => {
      const short =
        field === 'salt'
          ? { ...parts, salt: parts.salt.subarray(0, 15) }
          : { ...parts, hash: parts.hash.subarray(0, 31) };
      expect(parseArgon2Hash(phc(short))).toBeUndefined();
      expect(parseArgon2Hash(drydock(short))).toBeUndefined();
    },
  );

  fcTest.prop([partsArb, fc.constantFrom('v=18', 'v=16', 'v=20', 'v=', '19', 'V=19')])(
    'any version other than v=19 rejects',
    (parts, version) => {
      const raw = `$argon2id$${version}$m=${parts.m},t=${parts.t},p=${parts.p}$${unpadded(parts.salt)}$${unpadded(parts.hash)}`;
      expect(parseArgon2Hash(raw)).toBeUndefined();
    },
  );

  fcTest.prop([partsArb, fc.constantFrom('argon2i', 'argon2d', 'ARGON2ID', 'bcrypt', '')])(
    'any variant other than argon2id rejects',
    (parts, variant) => {
      expect(
        parseArgon2Hash(
          `$${variant}$v=19$m=${parts.m},t=${parts.t},p=${parts.p}$${unpadded(parts.salt)}$${unpadded(parts.hash)}`,
        ),
      ).toBeUndefined();
      expect(parseArgon2Hash(drydock(parts).replace('argon2id', variant))).toBeUndefined();
    },
  );
});

describe('verifyPassword fuzz tests', () => {
  fcTest.prop([fc.string({ maxLength: 40 }), fc.string({ unit: 'binary', maxLength: 200 })])(
    'resolves false for a malformed hash and never throws',
    async (password, hash) => {
      fc.pre(parseArgon2Hash(hash) === undefined);
      await expect(verifyPassword(password, hash)).resolves.toBe(false);
    },
  );

  fcTest.prop([fc.string({ maxLength: 40 }), partsArb, fc.constantFrom('salt', 'hash')])(
    'resolves false for a well-formed hash with a truncated field',
    async (password, parts, field) => {
      const short =
        field === 'salt'
          ? { ...parts, salt: parts.salt.subarray(0, 8) }
          : { ...parts, hash: parts.hash.subarray(0, 8) };
      await expect(verifyPassword(password, phc(short))).resolves.toBe(false);
    },
  );

  // Real derivation at 64 MiB / 3 passes, so the run count is fixed and small
  // and the FUZZ_NUM_RUNS profile does not scale it.
  it('hashPassword output parses back with the documented parameters and verifies', async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ maxLength: 30 }), async (password) => {
        const hash = await hashPassword(password);
        const parsed = parseArgon2Hash(hash);
        expect(parsed).toBeDefined();
        expect(parsed?.memory).toBe(65536);
        expect(parsed?.passes).toBe(3);
        expect(parsed?.parallelism).toBe(4);
        expect(parsed?.salt.length).toBe(16);
        expect(parsed?.hash.length).toBe(32);
        await expect(verifyPassword(password, hash)).resolves.toBe(true);
        await expect(verifyPassword(`${password}x`, hash)).resolves.toBe(false);
      }),
      { numRuns: 3 },
    );
  }, 30_000);
});
