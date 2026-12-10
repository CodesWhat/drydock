import {
  AGENT_DIGEST_UNSUPPORTED_MESSAGE,
  AgentApprovedDigestMismatchError,
  AgentDigestUnsupportedError,
  buildApprovedDigestPayload,
  CAPABILITY_UPDATE_DIGEST,
  carriesApprovedDigest,
  parseApprovedDigestMismatch,
} from './portwing-update-digest.js';

// Pins behavior of the Portwing update-digest helpers that mutation testing showed was
// unasserted. Equivalent mutants (no observable effect) are listed in the commit report.

const DIGEST = `sha256:${'a'.repeat(64)}`;
const INDEX = `sha256:${'b'.repeat(64)}`;

const mismatchResponse = (details: unknown, extra: Record<string, unknown> = {}) => ({
  response: { status: 409, data: { error: 'digest mismatch', details, ...extra } },
});

describe('buildApprovedDigestPayload', () => {
  test('names the capability', () => {
    expect(CAPABILITY_UPDATE_DIGEST).toBe('dd:update-digest');
  });

  test('is empty without a container or an approval', () => {
    expect(buildApprovedDigestPayload(undefined)).toStrictEqual({});
    expect(buildApprovedDigestPayload({} as never)).toStrictEqual({});
    expect(buildApprovedDigestPayload({ approvedDigest: undefined })).toStrictEqual({});
  });

  test('is empty when the approved digest is empty or not a string', () => {
    expect(buildApprovedDigestPayload({ approvedDigest: { digest: '' } as never })).toStrictEqual(
      {},
    );
    expect(buildApprovedDigestPayload({ approvedDigest: { digest: 7 } as never })).toStrictEqual(
      {},
    );
    expect(buildApprovedDigestPayload({ approvedDigest: {} as never })).toStrictEqual({});
  });

  test('carries the digest alone when there is no index digest', () => {
    expect(
      buildApprovedDigestPayload({ approvedDigest: { digest: DIGEST } as never }),
    ).toStrictEqual({ approvedDigest: { digest: DIGEST } });
  });

  test('leaves out an empty or non-string index digest', () => {
    expect(
      buildApprovedDigestPayload({ approvedDigest: { digest: DIGEST, indexDigest: '' } as never }),
    ).toStrictEqual({ approvedDigest: { digest: DIGEST } });
    expect(
      buildApprovedDigestPayload({ approvedDigest: { digest: DIGEST, indexDigest: 3 } as never }),
    ).toStrictEqual({ approvedDigest: { digest: DIGEST } });
  });

  test('carries the index digest when present', () => {
    expect(
      buildApprovedDigestPayload({
        approvedDigest: { digest: DIGEST, indexDigest: INDEX } as never,
      }),
    ).toStrictEqual({ approvedDigest: { digest: DIGEST, indexDigest: INDEX } });
  });

  test('carriesApprovedDigest follows the payload', () => {
    expect(carriesApprovedDigest(undefined)).toBe(false);
    expect(carriesApprovedDigest({ approvedDigest: { digest: '' } as never })).toBe(false);
    expect(carriesApprovedDigest({ approvedDigest: { digest: DIGEST } as never })).toBe(true);
  });
});

describe('agent digest errors', () => {
  test('AgentDigestUnsupportedError names the agent and the reason', () => {
    const error = new AgentDigestUnsupportedError('edge-1');
    expect(error.name).toBe('AgentDigestUnsupportedError');
    expect(error.message).toBe(`Agent edge-1: ${AGENT_DIGEST_UNSUPPORTED_MESSAGE}`);
    expect(AGENT_DIGEST_UNSUPPORTED_MESSAGE).toContain('dd:update-digest');
    expect(error).toBeInstanceOf(Error);
  });

  test('AgentApprovedDigestMismatchError without digests has no detail suffix', () => {
    const error = new AgentApprovedDigestMismatchError({});
    expect(error.name).toBe('AgentApprovedDigestMismatchError');
    expect(error.message).toBe(
      'Approved update refused by the agent: it pulled a digest other than the approved one. Nothing was changed; the new digest needs its own approval.',
    );
    expect(error.expected).toBeUndefined();
    expect(error.actual).toBeUndefined();
  });

  test('shows both digests when both are known', () => {
    const error = new AgentApprovedDigestMismatchError({ expected: DIGEST, actual: INDEX });
    expect(error.message).toContain(` (approved ${DIGEST}, pulled ${INDEX}).`);
    expect(error.expected).toBe(DIGEST);
    expect(error.actual).toBe(INDEX);
  });

  test('fills the missing side with unknown', () => {
    expect(new AgentApprovedDigestMismatchError({ expected: DIGEST }).message).toContain(
      ` (approved ${DIGEST}, pulled unknown).`,
    );
    expect(new AgentApprovedDigestMismatchError({ actual: INDEX }).message).toContain(
      ` (approved unknown, pulled ${INDEX}).`,
    );
  });

  test('keeps no response, so the duplicate-update classifier cannot mistake it for a 409', () => {
    const error = new AgentApprovedDigestMismatchError({ expected: DIGEST });
    expect('response' in error).toBe(false);
  });
});

describe('parseApprovedDigestMismatch', () => {
  test('reads expected and actual from a mismatch response', () => {
    const parsed = parseApprovedDigestMismatch(
      mismatchResponse({ reason: 'approved-digest-mismatch', expected: DIGEST, actual: INDEX }),
    );
    expect(parsed).toBeInstanceOf(AgentApprovedDigestMismatchError);
    expect(parsed?.expected).toBe(DIGEST);
    expect(parsed?.actual).toBe(INDEX);
  });

  test('ignores non-string expected and actual values', () => {
    const parsed = parseApprovedDigestMismatch(
      mismatchResponse({ reason: 'approved-digest-mismatch', expected: 1, actual: {} }),
    );
    expect(parsed).toBeInstanceOf(AgentApprovedDigestMismatchError);
    expect(parsed?.expected).toBeUndefined();
    expect(parsed?.actual).toBeUndefined();
  });

  test('tolerates a response with no error text', () => {
    const parsed = parseApprovedDigestMismatch({
      response: { data: { details: { reason: 'approved-digest-mismatch' } } },
    });
    expect(parsed).toBeInstanceOf(AgentApprovedDigestMismatchError);
  });

  test('returns undefined for anything that is not a mismatch, without throwing', () => {
    expect(parseApprovedDigestMismatch(undefined)).toBeUndefined();
    expect(parseApprovedDigestMismatch(null)).toBeUndefined();
    expect(parseApprovedDigestMismatch(new Error('boom'))).toBeUndefined();
    expect(parseApprovedDigestMismatch({ response: undefined })).toBeUndefined();
    expect(parseApprovedDigestMismatch({ response: {} })).toBeUndefined();
    expect(parseApprovedDigestMismatch({ response: { data: null } })).toBeUndefined();
    expect(parseApprovedDigestMismatch({ response: { data: 'text' } })).toBeUndefined();
    expect(parseApprovedDigestMismatch({ response: { data: {} } })).toBeUndefined();
    expect(parseApprovedDigestMismatch(mismatchResponse(null))).toBeUndefined();
    expect(parseApprovedDigestMismatch(mismatchResponse('approved-digest-mismatch'))).toBe(
      undefined,
    );
    expect(parseApprovedDigestMismatch(mismatchResponse({}))).toBeUndefined();
    expect(parseApprovedDigestMismatch(mismatchResponse({ reason: 'something-else' }))).toBe(
      undefined,
    );
  });
});
