import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import * as fingerprints from './credential-fingerprint.js';
import type { Database } from './db/driver.js';

describe('credential fingerprint store', () => {
  let db: Database;

  beforeEach(() => {
    db = createMigratedMemoryDatabase();
  });

  afterEach(() => {
    db.close();
  });

  test('throws before createCollections runs', () => {
    expect(() => fingerprints.getCredentialFingerprint('s1')).toThrow(/not initialised/);
  });

  test('computes a stable hex digest that ignores surrounding whitespace and never equals the hash', () => {
    const a = fingerprints.computeCredentialFingerprint('$argon2id$x');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprints.computeCredentialFingerprint('  $argon2id$x\n')).toBe(a);
    expect(fingerprints.computeCredentialFingerprint('$argon2id$y')).not.toBe(a);
    expect(a).not.toContain('argon2id');
  });

  test('reads back what was written and overwrites', () => {
    fingerprints.createCollections(db);
    expect(fingerprints.getCredentialFingerprint('s1')).toBeUndefined();
    fingerprints.setCredentialFingerprint('s1', 'aaa');
    fingerprints.setCredentialFingerprint('s2', 'bbb');
    expect(fingerprints.getCredentialFingerprint('s1')).toBe('aaa');
    fingerprints.setCredentialFingerprint('s1', 'ccc');
    expect(fingerprints.getCredentialFingerprint('s1')).toBe('ccc');
    expect(fingerprints.getCredentialFingerprint('s2')).toBe('bbb');
  });
});
