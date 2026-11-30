const mocks = vi.hoisted(() => ({ insertAudit: vi.fn() }));
vi.mock('../../../store/audit.js', () => ({ insertAudit: mocks.insertAudit }));

import {
  ApprovedDigestMismatchError,
  approvedDigestPullTarget,
  assertApprovedDigest,
} from './approved-digest-guard.js';

const APPROVED = `sha256:${'a'.repeat(64)}`;
const MOVED = `sha256:${'b'.repeat(64)}`;

function approved(...args: [approvedDigest?: unknown]) {
  const approvedDigest = args.length > 0 ? args[0] : { digest: APPROVED };
  return {
    name: 'web',
    watcher: 'local',
    image: { name: 'acme/web' },
    result: { tag: '2.0.0', digest: APPROVED },
    approvedDigest,
  } as never;
}

describe('assertApprovedDigest', () => {
  beforeEach(() => vi.clearAllMocks());

  test('lets the install through when the pulled digest is the approved one', () => {
    expect(() =>
      assertApprovedDigest(approved(), `registry/acme/web:2.0.0@${APPROVED}`, false),
    ).not.toThrow();
    expect(mocks.insertAudit).not.toHaveBeenCalled();
  });

  test('aborts and audits when the tag moved to a different digest after approval', () => {
    expect(() =>
      assertApprovedDigest(approved(), `registry/acme/web:2.0.0@${MOVED}`, false),
    ).toThrow(ApprovedDigestMismatchError);
    expect(mocks.insertAudit).toHaveBeenCalledTimes(1);
    expect(mocks.insertAudit.mock.calls[0][0]).toMatchObject({
      action: 'auto-update-blocked',
      status: 'error',
      containerImage: 'acme/web',
    });
  });

  test('fails closed when the pulled digest could not be determined', () => {
    expect(() => assertApprovedDigest(approved(), undefined, false)).toThrow(
      ApprovedDigestMismatchError,
    );
    expect(() => assertApprovedDigest(approved(), 'registry/acme/web:2.0.0', false)).toThrow(
      ApprovedDigestMismatchError,
    );
  });

  test('ignores a tag-only approval, which names no digest to bind', () => {
    expect(() =>
      assertApprovedDigest(approved(undefined), `registry/acme/web:2.0.0@${MOVED}`, false),
    ).not.toThrow();
  });

  test('ignores a mutable ref posing as a digest', () => {
    expect(() =>
      assertApprovedDigest(
        approved({ digest: '2.0.0' }),
        `registry/acme/web:2.0.0@${MOVED}`,
        false,
      ),
    ).not.toThrow();
  });

  test('does not apply when the caller named the image itself', () => {
    expect(() =>
      assertApprovedDigest(approved(), `registry/acme/web:2.0.0@${MOVED}`, true),
    ).not.toThrow();
  });

  test('does not apply without a container', () => {
    expect(() => assertApprovedDigest(undefined, `x@${MOVED}`, false)).not.toThrow();
  });
});

describe('approvedDigestPullTarget', () => {
  test('pulls a digest-bound approval by its digest and names the tag to restore', () => {
    expect(approvedDigestPullTarget(approved(), 'registry/acme/web:2.0.0')).toEqual({
      pullReference: `registry/acme/web@${APPROVED}`,
      repo: 'registry/acme/web',
      tag: '2.0.0',
    });
  });

  test('keeps a registry port out of the tag split', () => {
    expect(approvedDigestPullTarget(approved(), 'localhost:5000/acme/web:2.0.0')).toEqual({
      pullReference: `localhost:5000/acme/web@${APPROVED}`,
      repo: 'localhost:5000/acme/web',
      tag: '2.0.0',
    });
    expect(approvedDigestPullTarget(approved(), 'localhost:5000/acme/web')).toBeUndefined();
  });

  test('leaves tag-only approvals, mutable refs, digest-pinned images and no container alone', () => {
    expect(approvedDigestPullTarget(approved(undefined), 'acme/web:2.0.0')).toBeUndefined();
    expect(
      approvedDigestPullTarget(approved({ digest: '2.0.0' }), 'acme/web:2.0.0'),
    ).toBeUndefined();
    expect(approvedDigestPullTarget(approved(), `acme/web@${MOVED}`)).toBeUndefined();
    expect(approvedDigestPullTarget(undefined, 'acme/web:2.0.0')).toBeUndefined();
  });
});
