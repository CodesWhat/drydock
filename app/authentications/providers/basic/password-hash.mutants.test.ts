import { hashPassword, parseArgon2Hash, verifyPassword } from './password-hash.js';

const crypto = vi.hoisted(() => ({
  argon2Calls: [] as Array<{ algorithm: string; parameters: Record<string, unknown> }>,
  compareCalls: [] as Array<[Buffer, Buffer]>,
}));

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    argon2: (...args: Parameters<typeof actual.argon2>) => {
      crypto.argon2Calls.push({
        algorithm: args[0] as string,
        parameters: { ...(args[1] as unknown as Record<string, unknown>) },
      });
      actual.argon2(...args);
    },
    timingSafeEqual: (a: Buffer, b: Buffer) => {
      crypto.compareCalls.push([a, b]);
      return actual.timingSafeEqual(a, b);
    },
  };
});

const MEMORY = 19456;
const PASSES = 2;
const PARALLELISM = 1;
const SALT = Buffer.alloc(16, 7);

async function derive(password: string, tagLength: number, salt = SALT): Promise<Buffer> {
  const { argon2 } = await vi.importActual<typeof import('node:crypto')>('node:crypto');
  return new Promise((resolve, reject) => {
    argon2(
      'argon2id',
      {
        message: password,
        nonce: salt,
        memory: MEMORY,
        passes: PASSES,
        parallelism: PARALLELISM,
        tagLength,
      },
      (error, derived) => (error ? reject(error) : resolve(derived)),
    );
  });
}

const drydockForm = (hash: Buffer, salt = SALT) =>
  `argon2id$${MEMORY}$${PASSES}$${PARALLELISM}$${salt.toString('base64')}$${hash.toString('base64')}`;
const phcForm = (hash: Buffer, salt = SALT) =>
  `$argon2id$v=19$m=${MEMORY},t=${PASSES},p=${PARALLELISM}$${salt.toString('base64').replaceAll('=', '')}$${hash.toString('base64').replaceAll('=', '')}`;

describe('password-hash mutation guards', () => {
  beforeEach(() => {
    crypto.argon2Calls.length = 0;
    crypto.compareCalls.length = 0;
  });

  describe('numeric parameters are digits end to end', () => {
    const hash = Buffer.alloc(32, 1).toString('base64');
    const salt = SALT.toString('base64');

    test.each([
      ['memory', `argon2id$19456x7$2$1$${salt}$${hash}`],
      ['passes', `argon2id$19456$2x2$1$${salt}$${hash}`],
      ['parallelism', `argon2id$19456$2$1x1$${salt}$${hash}`],
      ['memory with a sign in the middle', `argon2id$19456-7$2$1$${salt}$${hash}`],
      ['memory with an interior space', `argon2id$19456 7$2$1$${salt}$${hash}`],
    ])('a Drydock hash with junk inside the %s digits is refused', async (_label, encoded) => {
      expect(parseArgon2Hash(encoded)).toBeUndefined();
      await expect(verifyPassword('anything', encoded)).resolves.toBe(false);
    });

    test.each([
      [
        'memory',
        `$argon2id$v=19$m=19456x7,t=2,p=1$${salt.replaceAll('=', '')}$${hash.replaceAll('=', '')}`,
      ],
      [
        'passes',
        `$argon2id$v=19$m=19456,t=2x2,p=1$${salt.replaceAll('=', '')}$${hash.replaceAll('=', '')}`,
      ],
      [
        'parallelism',
        `$argon2id$v=19$m=19456,t=2,p=1x1$${salt.replaceAll('=', '')}$${hash.replaceAll('=', '')}`,
      ],
    ])('a PHC hash with junk inside the %s digits is refused', (_label, encoded) => {
      expect(parseArgon2Hash(encoded)).toBeUndefined();
    });
  });

  describe('verification', () => {
    test('derives with argon2id and exactly the parameters the stored hash declares', async () => {
      const stored = await derive('s3cret-pass', 32);
      await expect(verifyPassword('s3cret-pass', phcForm(stored))).resolves.toBe(true);
      expect(crypto.argon2Calls).toHaveLength(1);
      const [call] = crypto.argon2Calls;
      expect(call.algorithm).toBe('argon2id');
      expect(call.parameters).toMatchObject({
        message: 's3cret-pass',
        memory: MEMORY,
        passes: PASSES,
        parallelism: PARALLELISM,
        tagLength: 32,
      });
      expect((call.parameters.nonce as Buffer).equals(SALT)).toBe(true);
    });

    test('compares the derived key to the stored key with timingSafeEqual', async () => {
      const stored = await derive('compare-me', 32);
      await verifyPassword('compare-me', phcForm(stored));
      expect(crypto.compareCalls).toHaveLength(1);
      expect(crypto.compareCalls[0][0].equals(stored)).toBe(true);
      expect(crypto.compareCalls[0][1].equals(stored)).toBe(true);
    });

    test('the legacy Drydock encoding verifies the right password and refuses a wrong one', async () => {
      const stored = await derive('legacy-pass', 32);
      const encoded = drydockForm(stored);
      await expect(verifyPassword('legacy-pass', encoded)).resolves.toBe(true);
      await expect(verifyPassword('legacy-pasS', encoded)).resolves.toBe(false);
      await expect(verifyPassword('', encoded)).resolves.toBe(false);
    });

    test('surrounding whitespace on the stored hash does not change the verdict', async () => {
      const stored = await derive('trim-pass', 32);
      await expect(verifyPassword('trim-pass', `\n  ${phcForm(stored)}  \n`)).resolves.toBe(true);
      await expect(verifyPassword('trim-pasS', `\n  ${phcForm(stored)}  \n`)).resolves.toBe(false);
    });

    test('a stored key longer than 32 bytes is derived to the same length and still verifies', async () => {
      const stored = await derive('long-tag', 48);
      await expect(verifyPassword('long-tag', phcForm(stored))).resolves.toBe(true);
      expect(crypto.argon2Calls[0].parameters.tagLength).toBe(48);
      await expect(verifyPassword('long-taG', phcForm(stored))).resolves.toBe(false);
    });

    test('a stored key that differs from the derived key in any single byte is refused', async () => {
      const stored = await derive('bit-flip', 32);
      for (const index of [0, 15, 31]) {
        const tampered = Buffer.from(stored);
        tampered[index] ^= 0x01;
        await expect(verifyPassword('bit-flip', phcForm(tampered))).resolves.toBe(false);
        await expect(verifyPassword('bit-flip', drydockForm(tampered))).resolves.toBe(false);
      }
    });

    test('a different salt yields a different verdict for the same password and key', async () => {
      const stored = await derive('salted', 32);
      const otherSalt = Buffer.alloc(16, 9);
      await expect(verifyPassword('salted', phcForm(stored, otherSalt))).resolves.toBe(false);
    });

    test('a hash that fails to parse never reaches argon2', async () => {
      await expect(verifyPassword('pw', '')).resolves.toBe(false);
      await expect(verifyPassword('pw', '$argon2id$v=19$m=1,t=1,p=1$AAAA$AAAA')).resolves.toBe(
        false,
      );
      await expect(verifyPassword('pw', 'argon2id$19456$2$1$AAAA$AAAA')).resolves.toBe(false);
      expect(crypto.argon2Calls).toHaveLength(0);
      expect(crypto.compareCalls).toHaveLength(0);
    });
  });

  describe('hashing', () => {
    test('writes argon2id with 64 MiB, 3 passes, 4 lanes, a 16-byte salt and a 32-byte key', async () => {
      const encoded = await hashPassword('write-me');
      expect(crypto.argon2Calls).toHaveLength(1);
      expect(crypto.argon2Calls[0].algorithm).toBe('argon2id');
      expect(crypto.argon2Calls[0].parameters).toMatchObject({
        message: 'write-me',
        memory: 65536,
        passes: 3,
        parallelism: 4,
        tagLength: 32,
      });
      const salt = crypto.argon2Calls[0].parameters.nonce as Buffer;
      expect(salt).toHaveLength(16);
      expect(salt.equals(Buffer.alloc(16))).toBe(false);
      const parsed = parseArgon2Hash(encoded);
      expect(parsed?.salt.equals(salt)).toBe(true);
      expect(encoded.split('$').slice(4).join('')).not.toContain('=');
    });
  });
});
