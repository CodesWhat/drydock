const mocks = vi.hoisted(() => ({ insertAudit: vi.fn() }));
vi.mock('../../../store/audit.js', () => ({ insertAudit: mocks.insertAudit }));

import {
  assertDispatchedDigest,
  DispatchedDigestMismatchError,
  parseDispatchedDigest,
  resolveDispatchedDigest,
} from './dispatched-digest.js';

const DISPATCHED = `sha256:${'a'.repeat(64)}`;
const RETAGGED = `sha256:${'b'.repeat(64)}`;
const INDEX = `sha256:${'c'.repeat(64)}`;

function dispatched(dispatchedDigest: unknown = { digest: DISPATCHED }) {
  return {
    name: 'web',
    watcher: 'local',
    agent: 'edge',
    image: { name: 'acme/web' },
    dispatchedDigest,
  } as never;
}

describe('resolveDispatchedDigest', () => {
  test('carries the candidate digest', () => {
    expect(resolveDispatchedDigest({ result: { tag: '2.0.0', digest: DISPATCHED } })).toStrictEqual(
      { digest: DISPATCHED },
    );
  });

  test('carries the index digest of a multi-arch candidate', () => {
    expect(
      resolveDispatchedDigest({ result: { tag: '2.0.0', digest: DISPATCHED, indexDigest: INDEX } }),
    ).toStrictEqual({ digest: DISPATCHED, indexDigest: INDEX });
  });

  test('drops an index digest that is not a real digest', () => {
    expect(
      resolveDispatchedDigest({
        result: { tag: '2.0.0', digest: DISPATCHED, indexDigest: 'latest' },
      }),
    ).toStrictEqual({ digest: DISPATCHED });
  });

  test('has nothing to carry for a tag-only candidate', () => {
    expect(resolveDispatchedDigest({ result: { tag: '2.0.0' } })).toBeUndefined();
    expect(resolveDispatchedDigest({})).toBeUndefined();
  });

  test('has nothing to carry when the digest is a tag fallback', () => {
    expect(resolveDispatchedDigest({ result: { tag: '2.0.0', digest: 'latest' } })).toBeUndefined();
  });

  test('leaves an approval that names a digest to its own check', () => {
    expect(
      resolveDispatchedDigest({
        result: { tag: '2.0.0', digest: DISPATCHED },
        approvedDigest: { digest: RETAGGED },
      }),
    ).toBeUndefined();
  });
});

describe('parseDispatchedDigest', () => {
  test('keeps only the two known fields', () => {
    expect(
      parseDispatchedDigest({ digest: DISPATCHED, indexDigest: INDEX, extra: 'x' }),
    ).toStrictEqual({ digest: DISPATCHED, indexDigest: INDEX });
  });

  test('accepts a digest with no index digest', () => {
    expect(parseDispatchedDigest({ digest: DISPATCHED })).toStrictEqual({ digest: DISPATCHED });
  });

  test('drops a malformed index digest', () => {
    expect(parseDispatchedDigest({ digest: DISPATCHED, indexDigest: 'latest' })).toStrictEqual({
      digest: DISPATCHED,
    });
  });

  test.each([
    ['a missing value', undefined],
    ['null', null],
    ['a string', DISPATCHED],
    ['an array', [DISPATCHED]],
    ['a tag instead of a digest', { digest: 'latest' }],
    ['an object with no digest', { indexDigest: INDEX }],
  ])('rejects %s', (_label, value) => {
    expect(parseDispatchedDigest(value)).toBeUndefined();
  });
});

describe('assertDispatchedDigest', () => {
  beforeEach(() => vi.clearAllMocks());

  test('lets the install through when the pulled digest is the dispatched one', () => {
    expect(() =>
      assertDispatchedDigest(dispatched(), `registry/acme/web:2.0.0@${DISPATCHED}`, false),
    ).not.toThrow();
    expect(mocks.insertAudit).not.toHaveBeenCalled();
  });

  test('lets the install through when the pull recorded the dispatched index digest', () => {
    expect(() =>
      assertDispatchedDigest(
        dispatched({ digest: DISPATCHED, indexDigest: INDEX }),
        `registry/acme/web@${INDEX}`,
        false,
      ),
    ).not.toThrow();
  });

  test('lets the install through when a multi-arch pull recorded the platform digest', () => {
    expect(() =>
      assertDispatchedDigest(
        dispatched({ digest: DISPATCHED, indexDigest: INDEX }),
        `registry/acme/web@${DISPATCHED}`,
        false,
      ),
    ).not.toThrow();
  });

  test('aborts when the tag moved and the pulled digest differs', () => {
    const run = () =>
      assertDispatchedDigest(dispatched(), `registry/acme/web:2.0.0@${RETAGGED}`, false);
    expect(run).toThrow(DispatchedDigestMismatchError);
    expect(run).toThrow(`pulled digest ${RETAGGED} is not the digest ${DISPATCHED}`);
  });

  test('aborts when the pulled digest matches neither the manifest nor the index digest', () => {
    expect(() =>
      assertDispatchedDigest(
        dispatched({ digest: DISPATCHED, indexDigest: INDEX }),
        `registry/acme/web@${RETAGGED}`,
        false,
      ),
    ).toThrow(DispatchedDigestMismatchError);
  });

  test('audits the refusal with both digests', () => {
    expect(() =>
      assertDispatchedDigest(dispatched(), `registry/acme/web:2.0.0@${RETAGGED}`, false),
    ).toThrow();
    expect(mocks.insertAudit).toHaveBeenCalledTimes(1);
    expect(mocks.insertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auto-update-blocked',
        status: 'error',
        containerImage: 'acme/web',
        details: expect.stringContaining(RETAGGED),
      }),
    );
    expect(mocks.insertAudit.mock.calls[0][0].details).toContain(DISPATCHED);
    expect(mocks.insertAudit.mock.calls[0][0].containerName).toContain('web');
  });

  test('keeps the old behavior when the dispatch carried no digest', () => {
    expect(() =>
      assertDispatchedDigest(
        { name: 'web', image: { name: 'acme/web' } } as never,
        `registry/acme/web@${RETAGGED}`,
        false,
      ),
    ).not.toThrow();
    expect(mocks.insertAudit).not.toHaveBeenCalled();
  });

  test('does nothing without a container', () => {
    expect(() =>
      assertDispatchedDigest(undefined, `registry/acme/web@${RETAGGED}`, false),
    ).not.toThrow();
  });

  test('does not hold a caller that names the image itself', () => {
    expect(() =>
      assertDispatchedDigest(dispatched(), `registry/acme/web@${RETAGGED}`, true),
    ).not.toThrow();
    expect(mocks.insertAudit).not.toHaveBeenCalled();
  });

  test('leaves a pull whose digest could not be determined to the binding policy', () => {
    expect(() => assertDispatchedDigest(dispatched(), undefined, false)).not.toThrow();
    expect(() =>
      assertDispatchedDigest(dispatched(), 'registry/acme/web:2.0.0', false),
    ).not.toThrow();
    expect(mocks.insertAudit).not.toHaveBeenCalled();
  });
});
