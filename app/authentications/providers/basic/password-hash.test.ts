import { hashPassword, parseArgon2Hash, verifyPassword } from './password-hash.js';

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
});
