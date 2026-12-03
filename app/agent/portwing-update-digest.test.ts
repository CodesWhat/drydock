import { describe, expect, test } from 'vitest';
import {
  AgentApprovedDigestMismatchError,
  buildApprovedDigestPayload,
  carriesApprovedDigest,
  parseApprovedDigestMismatch,
} from './portwing-update-digest.js';

describe('buildApprovedDigestPayload', () => {
  test('is empty without an approved digest', () => {
    expect(buildApprovedDigestPayload(undefined)).toEqual({});
    expect(buildApprovedDigestPayload({})).toEqual({});
    expect(carriesApprovedDigest({})).toBe(false);
  });

  test('carries digest and indexDigest', () => {
    expect(
      buildApprovedDigestPayload({
        approvedDigest: { digest: 'sha256:a', indexDigest: 'sha256:b' },
      }),
    ).toEqual({ approvedDigest: { digest: 'sha256:a', indexDigest: 'sha256:b' } });
    expect(carriesApprovedDigest({ approvedDigest: { digest: 'sha256:a' } })).toBe(true);
  });

  test('omits an absent indexDigest', () => {
    expect(buildApprovedDigestPayload({ approvedDigest: { digest: 'sha256:a' } })).toEqual({
      approvedDigest: { digest: 'sha256:a' },
    });
  });
});

describe('parseApprovedDigestMismatch', () => {
  const response = (data: unknown) => ({ response: { status: 409, data } });

  test('maps the mismatch reason and drops the agent response', () => {
    const error = response({
      error: 'digest mismatch',
      details: { reason: 'approved-digest-mismatch', expected: 'sha256:a', actual: 'sha256:b' },
    });
    const parsed = parseApprovedDigestMismatch(error);
    expect(parsed).toBeInstanceOf(AgentApprovedDigestMismatchError);
    expect(parsed?.message).toContain('sha256:a');
    expect(parsed?.message).toContain('sha256:b');
    expect(parsed?.message).toContain('own approval');
    expect(parsed).not.toHaveProperty('response');
  });

  test('ignores other errors', () => {
    expect(parseApprovedDigestMismatch(new Error('x'))).toBeUndefined();
    expect(parseApprovedDigestMismatch(response({ error: 'x' }))).toBeUndefined();
    expect(
      parseApprovedDigestMismatch(response({ error: 'x', details: { reason: 'other' } })),
    ).toBeUndefined();
  });

  test('tolerates missing expected and actual', () => {
    const parsed = parseApprovedDigestMismatch(
      response({ details: { reason: 'approved-digest-mismatch' } }),
    );
    expect(parsed?.message).not.toContain('approved unknown');
  });

  test('names an unknown side when only one digest is reported', () => {
    const onlyExpected = parseApprovedDigestMismatch(
      response({ details: { reason: 'approved-digest-mismatch', expected: 'sha256:a' } }),
    );
    expect(onlyExpected?.message).toContain('approved sha256:a, pulled unknown');
    const onlyActual = parseApprovedDigestMismatch(
      response({ details: { reason: 'approved-digest-mismatch', actual: 'sha256:b' } }),
    );
    expect(onlyActual?.message).toContain('approved unknown, pulled sha256:b');
  });
});
