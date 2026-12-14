import { oidcSubjectKey, userOwner } from './oidc-subject-key.js';

describe('oidcSubjectKey', () => {
  test('prefixes the identity id', () => {
    expect(oidcSubjectKey('id-olive')).toBe('oidc:id-olive');
  });
});

describe('userOwner', () => {
  test('is user:<name>, trimmed, for a local user', () => {
    expect(userOwner('  olive ')).toBe('user:olive');
  });

  test('is the identity once one is linked, whatever the name', () => {
    expect(userOwner('olive', 'id-olive')).toBe('user:oidc:id-olive');
    expect(userOwner('anything', 'id-olive')).toBe('user:oidc:id-olive');
  });
});
