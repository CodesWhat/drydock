/**
 * Mutation-killing tests for `group-policy.ts`: the exact error identity and wording, strict
 * (unconverted) validation of an action body, and the absence of keys a rule did not set.
 */
import {
  GroupPolicyValidationError,
  normalizeGroupPolicyActions,
  normalizeGroupPolicyUpdatePolicy,
} from './group-policy.js';

describe('GroupPolicyValidationError', () => {
  test('is named after its class', () => {
    const error = new GroupPolicyValidationError('boom');

    expect(error.name).toBe('GroupPolicyValidationError');
    expect(error.message).toBe('boom');
    expect(error).toBeInstanceOf(Error);
  });
});

describe('normalizeGroupPolicyUpdatePolicy messages', () => {
  test('a schema violation is prefixed as an update policy error', () => {
    expect(() => normalizeGroupPolicyUpdatePolicy({ unknownField: true })).toThrow(
      /^Invalid group update policy: /,
    );
  });

  test('an invalid skip tag names the tag and the accepted forms', () => {
    expect(() => normalizeGroupPolicyUpdatePolicy({ skipTags: ['-bad'] })).toThrow(
      'Invalid group update policy: skip tag "-bad" is not a valid Docker tag (letters, digits, "_", "." and "-", up to 128 characters, not starting with "." or "-") or a major:N / minor:N.M line entry',
    );
  });
});

describe('normalizeGroupPolicyActions', () => {
  test('a schema violation is prefixed as an action rules error', () => {
    expect(() => normalizeGroupPolicyActions({ unknownField: true })).toThrow(
      /^Invalid group action rules: /,
    );
  });

  test('an invalid exclude entry is quoted in the message', () => {
    expect(() => normalizeGroupPolicyActions({ exclude: ['docker.local:bogus'] })).toThrow(
      'Invalid group action rules: "docker.local:bogus" is not a trigger reference. Use a trigger id or name, optionally followed by :threshold',
    );
  });

  test('validates strictly instead of converting a JSON string into a list', () => {
    expect(() => normalizeGroupPolicyActions({ exclude: '["docker.local"]' })).toThrow(
      GroupPolicyValidationError,
    );
  });

  test('an exclude-only body carries no updateMode key', () => {
    expect(normalizeGroupPolicyActions({ exclude: ['docker.local'] })).toStrictEqual({
      exclude: ['docker.local'],
    });
  });

  test('an updateMode-only body carries no exclude key', () => {
    expect(normalizeGroupPolicyActions({ updateMode: 'manual' })).toStrictEqual({
      updateMode: 'manual',
    });
  });
});
