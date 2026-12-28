import { hashPassword, parseArgon2Hash, verifyPassword } from './password-hash.js';

const argon2Failure = vi.hoisted(() => ({ error: undefined as Error | undefined }));

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    argon2: (...args: Parameters<typeof actual.argon2>) => {
      if (argon2Failure.error) {
        const callback = args[2];
        callback(argon2Failure.error, Buffer.alloc(0));
        return;
      }
      actual.argon2(...args);
    },
  };
});

// Hash used by the existing Basic tests (PHC form), password "password".
const ENV_PHC_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$MDEyMzQ1Njc4OWFiY2RlZg$b3Ybx1vWmzhYK1fYvPLl4kHtVwHi8Vhyy5I1HXVYZnU';

describe('password-hash', () => {
  test('hashPassword writes PHC argon2id with the documented parameters', async () => {
    const hash = await hashPassword('correct horse battery');
    expect(hash).toMatch(
      /^\$argon2id\$v=19\$m=65536,t=3,p=4\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/,
    );
    const parsed = parseArgon2Hash(hash);
    expect(parsed?.salt).toHaveLength(16);
    expect(parsed?.hash).toHaveLength(32);
  });

  test('round-trips and rejects a wrong password', async () => {
    const hash = await hashPassword('correct horse battery');
    await expect(verifyPassword('correct horse battery', hash)).resolves.toBe(true);
    await expect(verifyPassword('wrong horse battery', hash)).resolves.toBe(false);
  });

  test('uses a fresh salt every time', async () => {
    const [a, b] = await Promise.all([
      hashPassword('same-password-1'),
      hashPassword('same-password-1'),
    ]);
    expect(a).not.toBe(b);
  });

  test('still reads the env hash formats and refuses garbage', async () => {
    expect(parseArgon2Hash(ENV_PHC_HASH)).toBeDefined();
    await expect(verifyPassword('x', 'not-a-hash')).resolves.toBe(false);
    await expect(verifyPassword('x', ENV_PHC_HASH)).resolves.toBe(false);
  });

  describe('parsing and rejection pinned', () => {
    const SALT_BYTES = Buffer.from('0123456789abcdef');
    const HASH_BYTES = Buffer.from('0123456789abcdef0123456789abcdef');
    // 16 bytes -> 24 chars with '==' padding, 32 bytes -> 44 chars with '=' padding
    const SALT_PADDED = SALT_BYTES.toString('base64');
    const HASH_PADDED = HASH_BYTES.toString('base64');
    const SALT = SALT_PADDED.replaceAll('=', '');
    const HASH = HASH_PADDED.replaceAll('=', '');
    const drydock = (
      m: string | number = 19456,
      t: string | number = 2,
      p: string | number = 1,
      salt = SALT,
      hash = HASH,
    ) => `argon2id$${m}$${t}$${p}$${salt}$${hash}`;
    const phc = (params = 'm=19456,t=2,p=1', salt = SALT, hash = HASH, prefix = '$argon2id$v=19') =>
      `${prefix}$${params}$${salt}$${hash}`;

    afterEach(() => {
      argon2Failure.error = undefined;
    });

    test('parses both encodings into their parameters and raw bytes', () => {
      for (const encoded of [drydock(), phc(), drydock(19456, 2, 1, SALT_PADDED, HASH_PADDED)]) {
        const parsed = parseArgon2Hash(encoded);
        expect(parsed).toMatchObject({ memory: 19456, passes: 2, parallelism: 1 });
        expect(parsed?.salt.equals(SALT_BYTES)).toBe(true);
        expect(parsed?.hash.equals(HASH_BYTES)).toBe(true);
      }
    });

    test('trims surrounding whitespace before parsing', () => {
      expect(parseArgon2Hash(`  ${phc()}\n`)).toBeDefined();
    });

    test('reads url-safe base64 the same as standard base64', () => {
      const urlSafeSalt = Buffer.from([0xfb, 0xff, 0xfe, ...Buffer.alloc(13, 1)]);
      const standard = urlSafeSalt.toString('base64').replaceAll('=', '');
      const urlSafe = standard.replaceAll('+', '-').replaceAll('/', '_');
      expect(urlSafe).not.toBe(standard);
      expect(parseArgon2Hash(drydock(19456, 2, 1, urlSafe))?.salt.equals(urlSafeSalt)).toBe(true);
      expect(parseArgon2Hash(drydock(19456, 2, 1, standard))?.salt.equals(urlSafeSalt)).toBe(true);
    });

    test.each([
      ['memory with trailing junk', drydock('19456x')],
      ['memory with leading junk', drydock('x19456')],
      ['passes with trailing junk', drydock(19456, '2x')],
      ['passes with leading junk', drydock(19456, 'x2')],
      ['parallelism with trailing junk', drydock(19456, 2, '1x')],
      ['parallelism with leading junk', drydock(19456, 2, 'x1')],
      ['negative memory', drydock('-19456')],
      ['zero passes', drydock(19456, 0)],
      ['zero parallelism', drydock(19456, 2, 0)],
      ['unsafe memory integer', drydock('99999999999999999999')],
      ['empty memory', drydock('')],
      ['memory below the minimum', drydock(19455)],
      ['memory above the maximum', drydock(1048577)],
      ['passes below the minimum', drydock(19456, 1)],
      ['passes above the maximum', drydock(19456, 101)],
      ['parallelism above the maximum', drydock(19456, 2, 17)],
    ])('rejects a Drydock hash with %s', (_label, encoded) => {
      expect(parseArgon2Hash(encoded)).toBeUndefined();
    });

    test('accepts the parameter bounds exactly', () => {
      expect(parseArgon2Hash(drydock(19456, 2, 1))).toBeDefined();
      expect(parseArgon2Hash(drydock(1048576, 100, 16))).toBeDefined();
    });

    test.each([
      ['an extra field', `${drydock()}$extra`],
      ['a missing field', `argon2id$19456$2$1$${SALT}`],
      ['a different algorithm name', drydock().replace('argon2id', 'argon2i')],
      ['an empty algorithm name', `$${drydock().slice('argon2id$'.length)}`],
      ['an arbitrary prefix', `foo${drydock().slice('argon2id'.length)}`],
    ])('rejects a Drydock hash with %s', (_label, encoded) => {
      expect(parseArgon2Hash(encoded)).toBeUndefined();
    });

    test.each([
      ['an extra field', `${phc()}$extra`],
      ['a missing field', `$argon2id$v=19$m=19456,t=2,p=1$${SALT}`],
      ['a non-empty leading segment', phc(undefined, SALT, HASH, 'x$argon2id$v=19')],
      ['a different algorithm', phc(undefined, SALT, HASH, '$argon2i$v=19')],
      ['an older version', phc(undefined, SALT, HASH, '$argon2id$v=16')],
      ['a newer version', phc(undefined, SALT, HASH, '$argon2id$v=20')],
      ['a missing version', phc(undefined, SALT, HASH, '$argon2id$m=1')],
      ['a fourth parameter', phc('m=19456,t=2,p=1,x=4')],
      ['only two parameters', phc('m=19456,t=2')],
      ['a duplicate parameter', phc('m=19456,m=19456,t=2')],
      ['an unknown parameter key', phc('m=19456,t=2,x=1')],
      ['an unknown parameter key that sorts before m', phc('a=1,m=19456,t=2,p=1')],
      ['a parameter without a value', phc('m=19456,t=2,p')],
      ['a parameter with two equals signs', phc('m=19456,t=2,p=1=1')],
      ['an empty parameter value', phc('m=,t=2,p=1')],
      ['out-of-range memory', phc('m=100,t=2,p=1')],
      ['out-of-range passes', phc('m=19456,t=1,p=1')],
      ['out-of-range parallelism', phc('m=19456,t=2,p=17')],
    ])('rejects a PHC hash with %s', (_label, encoded) => {
      expect(parseArgon2Hash(encoded)).toBeUndefined();
    });

    test('reads multi-digit PHC passes and parallelism', () => {
      expect(parseArgon2Hash(phc('m=19456,t=10,p=16'))).toMatchObject({
        memory: 19456,
        passes: 10,
        parallelism: 16,
      });
    });

    test('reads PHC parameters in any order', () => {
      expect(parseArgon2Hash(phc('p=1,t=2,m=19456'))).toMatchObject({
        memory: 19456,
        passes: 2,
        parallelism: 1,
      });
    });

    test.each([
      ['an empty salt', '', HASH],
      ['an empty hash', SALT, ''],
      ['a salt with a trailing invalid character', `${SALT}!`, HASH],
      ['a salt with a leading invalid character', `!${SALT}`, HASH],
      ['a hash with a trailing invalid character', SALT, `${HASH}!`],
      ['a hash with a leading invalid character', SALT, `!${HASH}`],
      ['a salt with an interior invalid character', `${SALT.slice(0, 5)}.${SALT.slice(6)}`, HASH],
      ['a salt with three padding characters', `${SALT}===`, HASH],
      ['a salt with misplaced padding', `${SALT.slice(0, 10)}=${SALT.slice(10)}`, HASH],
      ['a salt whose padding does not align to four characters', `${SALT}=`, HASH],
      ['a hash whose padding does not align to four characters', SALT, `${HASH}==`],
      ['an unpadded salt that is one character past a block', 'A'.repeat(25), HASH],
      ['an unpadded hash that is one character past a block', SALT, 'A'.repeat(45)],
      ['a salt shorter than 16 bytes', Buffer.alloc(15, 1).toString('base64'), HASH],
      ['a hash shorter than 32 bytes', SALT, Buffer.alloc(31, 1).toString('base64')],
    ])('rejects both encodings with %s', (_label, salt, hash) => {
      expect(parseArgon2Hash(drydock(19456, 2, 1, salt, hash))).toBeUndefined();
      expect(parseArgon2Hash(phc('m=19456,t=2,p=1', salt, hash))).toBeUndefined();
    });

    test('accepts a salt and hash of exactly the minimum length', () => {
      const parsed = parseArgon2Hash(
        drydock(
          19456,
          2,
          1,
          Buffer.alloc(16, 1).toString('base64'),
          Buffer.alloc(32, 1).toString('base64'),
        ),
      );
      expect(parsed?.salt).toHaveLength(16);
      expect(parsed?.hash).toHaveLength(32);
    });

    test('verifyPassword refuses a hash that does not parse without deriving anything', async () => {
      await expect(verifyPassword('pw', drydock(19455))).resolves.toBe(false);
      await expect(
        verifyPassword('pw', phc(undefined, SALT, HASH, '$argon2id$v=16')),
      ).resolves.toBe(false);
    });

    test('verifyPassword reports false rather than throwing when derivation fails', async () => {
      argon2Failure.error = new Error('argon2 exploded');
      await expect(verifyPassword('pw', phc())).resolves.toBe(false);
    });

    test('hashPassword surfaces a derivation failure instead of emitting a hash', async () => {
      argon2Failure.error = new Error('argon2 exploded');
      await expect(hashPassword('pw')).rejects.toThrow('argon2 exploded');
    });
  });
});
