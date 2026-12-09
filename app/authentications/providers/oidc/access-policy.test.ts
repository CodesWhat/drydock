import {
  enforceOidcAccessPolicy,
  extractGroups,
  isOidcAccessPolicyConfigured,
  OidcAccessDeniedError,
} from './access-policy.js';

describe('enforceOidcAccessPolicy', () => {
  test('allows everyone when no option is set', () => {
    expect(() => enforceOidcAccessPolicy({}, {})).not.toThrow();
    expect(isOidcAccessPolicyConfigured({})).toBe(false);
    expect(isOidcAccessPolicyConfigured({ allowedemails: ' , ' })).toBe(false);
  });

  test('allows a listed email, case-insensitively', () => {
    const config = { allowedemails: 'Alice@Example.com, bob@example.com' };
    expect(() =>
      enforceOidcAccessPolicy(config, { email: 'ALICE@example.COM', email_verified: true }),
    ).not.toThrow();
  });

  test('allows a listed domain, case-insensitively and with a leading at-sign', () => {
    const config = { allowedemaildomains: '@Example.com' };
    expect(() =>
      enforceOidcAccessPolicy(config, { email: 'x@EXAMPLE.com', email_verified: true }),
    ).not.toThrow();
  });

  test('denies an email claim with no domain part against a domain list', () => {
    const config = { allowedemaildomains: 'example.com' };
    expect(() =>
      enforceOidcAccessPolicy(config, { email: 'example.com', email_verified: true }),
    ).toThrow('email is not on the allowlist');
  });

  test('denies an email with an empty local part even when its domain is listed', () => {
    const config = { allowedemaildomains: 'allowed.test' };
    expect(() =>
      enforceOidcAccessPolicy(config, { email: '@allowed.test', email_verified: true }),
    ).toThrow('email is not on the allowlist');
    expect(() =>
      enforceOidcAccessPolicy(config, { email: 'a@allowed.test', email_verified: true }),
    ).not.toThrow();
  });

  test('denies an email with an empty local part even when the exact address is listed', () => {
    const config = { allowedemails: '@allowed.test' };
    expect(() =>
      enforceOidcAccessPolicy(config, { email: '@allowed.test', email_verified: true }),
    ).toThrow('email is not on the allowlist');
  });

  test('email and domain lists are alternatives', () => {
    const config = { allowedemails: 'a@one.test', allowedemaildomains: 'two.test' };
    expect(() =>
      enforceOidcAccessPolicy(config, { email: 'a@one.test', email_verified: true }),
    ).not.toThrow();
    expect(() =>
      enforceOidcAccessPolicy(config, { email: 'z@two.test', email_verified: true }),
    ).not.toThrow();
    expect(() =>
      enforceOidcAccessPolicy(config, { email: 'z@three.test', email_verified: true }),
    ).toThrow(OidcAccessDeniedError);
  });

  test('does not match subdomains or look-alike domains', () => {
    const config = { allowedemaildomains: 'example.com' };
    expect(() => enforceOidcAccessPolicy(config, { email: 'x@sub.example.com' })).toThrow();
    expect(() => enforceOidcAccessPolicy(config, { email: 'x@notexample.com' })).toThrow();
    expect(() => enforceOidcAccessPolicy(config, { email: 'x@example.com.evil.test' })).toThrow();
  });

  test('denies a missing or non-string email claim', () => {
    const config = { allowedemails: 'a@one.test' };
    expect(() => enforceOidcAccessPolicy(config, {})).toThrow('email claim is missing');
    expect(() => enforceOidcAccessPolicy(config, { email: 42 })).toThrow(OidcAccessDeniedError);
  });

  test('denies an unverified or unproven email, allows only an affirmative email_verified', () => {
    const config = { allowedemails: 'a@one.test' };
    expect(() =>
      enforceOidcAccessPolicy(config, { email: 'a@one.test', email_verified: false }),
    ).toThrow('email is not verified');
    expect(() =>
      enforceOidcAccessPolicy(config, { email: 'a@one.test', email_verified: 'false' }),
    ).toThrow('email is not verified');
    expect(() =>
      enforceOidcAccessPolicy(config, { email: 'a@one.test', email_verified: true }),
    ).not.toThrow();
    expect(() =>
      enforceOidcAccessPolicy(config, { email: 'a@one.test', email_verified: 'true' }),
    ).not.toThrow();
  });

  test('denies an allowlisted email or domain when email_verified is absent or malformed', () => {
    for (const config of [{ allowedemails: 'a@one.test' }, { allowedemaildomains: 'one.test' }]) {
      expect(() => enforceOidcAccessPolicy(config, { email: 'a@one.test' })).toThrow(
        'email is not verified',
      );
      expect(() =>
        enforceOidcAccessPolicy(config, { email: 'a@one.test', email_verified: null }),
      ).toThrow('email is not verified');
      expect(() =>
        enforceOidcAccessPolicy(config, { email: 'a@one.test', email_verified: 1 }),
      ).toThrow('email is not verified');
    }
  });

  test('allowunverifiedemail admits an allowlisted email that omits email_verified', () => {
    const config = { allowedemails: 'a@one.test', allowunverifiedemail: true };
    expect(() => enforceOidcAccessPolicy(config, { email: 'a@one.test' })).not.toThrow();
    expect(() =>
      enforceOidcAccessPolicy(config, { email: 'a@one.test', email_verified: undefined }),
    ).not.toThrow();
  });

  test('allowunverifiedemail still denies an explicit false and a non-allowlisted email', () => {
    const config = { allowedemails: 'a@one.test', allowunverifiedemail: true };
    expect(() =>
      enforceOidcAccessPolicy(config, { email: 'a@one.test', email_verified: false }),
    ).toThrow('email is not verified');
    expect(() => enforceOidcAccessPolicy(config, { email: 'b@one.test' })).toThrow(
      'email is not on the allowlist',
    );
  });

  test('requireemailverified keeps a missing claim denied even with allowunverifiedemail', () => {
    const strict = {
      allowedemails: 'a@one.test',
      requireemailverified: true,
      allowunverifiedemail: true,
    };
    expect(() => enforceOidcAccessPolicy(strict, { email: 'a@one.test' })).toThrow(
      'email is not verified',
    );
    expect(() =>
      enforceOidcAccessPolicy(strict, { email: 'a@one.test', email_verified: true }),
    ).not.toThrow();
    expect(() =>
      enforceOidcAccessPolicy(strict, { email: 'a@one.test', email_verified: false }),
    ).toThrow('email is not verified');
    expect(() =>
      enforceOidcAccessPolicy(
        { allowedemails: 'a@one.test', requireemailverified: false, allowunverifiedemail: true },
        { email: 'a@one.test' },
      ),
    ).not.toThrow();
  });

  test('does not require email_verified when only a group is required', () => {
    expect(() =>
      enforceOidcAccessPolicy(
        { requiredgroup: 'dd' },
        { groups: ['dd'], email: 'a@b.test', email_verified: false },
      ),
    ).not.toThrow();
  });

  test('required group accepts an array claim', () => {
    expect(() =>
      enforceOidcAccessPolicy({ requiredgroup: 'dd-admins' }, { groups: ['x', 'dd-admins'] }),
    ).not.toThrow();
    expect(() =>
      enforceOidcAccessPolicy({ requiredgroup: 'dd-admins' }, { groups: ['x', 'y'] }),
    ).toThrow('required group is missing');
  });

  test('required group accepts a string claim, comma or space separated', () => {
    expect(() =>
      enforceOidcAccessPolicy({ requiredgroup: 'dd' }, { groups: 'a, dd,b' }),
    ).not.toThrow();
    expect(() =>
      enforceOidcAccessPolicy({ requiredgroup: 'dd' }, { groups: 'a dd' }),
    ).not.toThrow();
    expect(() => enforceOidcAccessPolicy({ requiredgroup: 'dd' }, { groups: 'ddx' })).toThrow();
  });

  test('group matching is exact', () => {
    expect(() => enforceOidcAccessPolicy({ requiredgroup: 'dd' }, { groups: ['DD'] })).toThrow();
  });

  test('denies when the group claim is missing or the wrong type', () => {
    expect(() => enforceOidcAccessPolicy({ requiredgroup: 'dd' }, {})).toThrow(
      OidcAccessDeniedError,
    );
    expect(() => enforceOidcAccessPolicy({ requiredgroup: 'dd' }, { groups: 5 })).toThrow();
    expect(() =>
      enforceOidcAccessPolicy({ requiredgroup: 'dd' }, { groups: [{ name: 'dd' }] }),
    ).toThrow();
  });

  test('honours a custom claim name and ignores the default one', () => {
    const config = { requiredgroup: 'dd', groupclaim: 'roles' };
    expect(() => enforceOidcAccessPolicy(config, { roles: ['dd'] })).not.toThrow();
    expect(() => enforceOidcAccessPolicy(config, { groups: ['dd'] })).toThrow();
  });

  test('does not read inherited properties as the claim', () => {
    expect(() =>
      enforceOidcAccessPolicy({ requiredgroup: 'dd', groupclaim: 'constructor' }, {}),
    ).toThrow();
  });

  test('requires both the email check and the group when both are set', () => {
    const config = { allowedemaildomains: 'example.com', requiredgroup: 'dd' };
    expect(() =>
      enforceOidcAccessPolicy(config, {
        email: 'a@example.com',
        email_verified: true,
        groups: ['dd'],
      }),
    ).not.toThrow();
    expect(() =>
      enforceOidcAccessPolicy(config, { email: 'a@example.com', email_verified: true, groups: [] }),
    ).toThrow();
    expect(() =>
      enforceOidcAccessPolicy(config, {
        email: 'a@evil.test',
        email_verified: true,
        groups: ['dd'],
      }),
    ).toThrow();
  });

  test('denial messages never contain claim values', () => {
    const attempt = () =>
      enforceOidcAccessPolicy(
        { allowedemails: 'a@one.test' },
        { email: 'secret.person@private.test', email_verified: true },
      );

    expect(attempt).toThrow('email is not on the allowlist');
    expect(attempt).not.toThrow(/secret\.person|private\.test/);
  });
});

describe('OidcAccessDeniedError', () => {
  test('carries its name, reason and prefixed message', () => {
    const error = new OidcAccessDeniedError('nope');
    expect(error.name).toBe('OidcAccessDeniedError');
    expect(error.reason).toBe('nope');
    expect(error.message).toBe('OIDC access denied: nope');
  });
});

describe('extractGroups', () => {
  test('keeps only string entries of an array claim', () => {
    expect(extractGroups(['a', 1, null, 'b', {}])).toEqual(['a', 'b']);
  });

  test('splits a string claim on commas and whitespace and drops empty entries', () => {
    expect(extractGroups(' a, b,,c  d ,')).toEqual(['a', 'b', 'c', 'd']);
  });

  test('is empty for a claim that is neither an array nor a string', () => {
    expect(extractGroups(42)).toEqual([]);
    expect(extractGroups(undefined)).toEqual([]);
    expect(extractGroups({ groups: ['a'] })).toEqual([]);
  });
});

describe('isOidcAccessPolicyConfigured per option', () => {
  test.each([
    [{ allowedemails: 'a@one.test' }, true],
    [{ allowedemaildomains: 'one.test' }, true],
    [{ requiredgroup: 'admins' }, true],
    [{ allowedemaildomains: ' , ' }, false],
    [{ requiredgroup: '   ' }, false],
  ])('%j -> %s', (configuration, expected) => {
    expect(isOidcAccessPolicyConfigured(configuration)).toBe(expected);
  });
});

describe('enforceOidcAccessPolicy edge cases', () => {
  test('trims the email claim before matching', () => {
    expect(() =>
      enforceOidcAccessPolicy(
        { allowedemails: 'a@one.test' },
        { email: '  A@one.test  ', email_verified: true },
      ),
    ).not.toThrow();
  });

  test('only strips a leading at-sign from a configured domain', () => {
    expect(() =>
      enforceOidcAccessPolicy(
        { allowedemaildomains: 'a@b.com' },
        { email: 'x@ab.com', email_verified: true },
      ),
    ).toThrow('email is not on the allowlist');
  });

  test('an empty configured domain never admits an email with no domain part', () => {
    const config = { allowedemaildomains: '@' };
    expect(() => enforceOidcAccessPolicy(config, { email: 'user@', email_verified: true })).toThrow(
      'email is not on the allowlist',
    );
    expect(() => enforceOidcAccessPolicy(config, { email: 'user', email_verified: true })).toThrow(
      'email is not on the allowlist',
    );
  });

  test('trims the required group before comparing', () => {
    expect(() =>
      enforceOidcAccessPolicy({ requiredgroup: ' admins ' }, { groups: ['admins'] }),
    ).not.toThrow();
  });
});
