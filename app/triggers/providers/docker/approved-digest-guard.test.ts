const mocks = vi.hoisted(() => ({ insertAudit: vi.fn() }));
vi.mock('../../../store/audit.js', () => ({ insertAudit: mocks.insertAudit }));

import { ApprovedDigestMismatchError, assertApprovedDigest } from './approved-digest-guard.js';

const APPROVED = `sha256:${'a'.repeat(64)}`;
const MOVED = `sha256:${'b'.repeat(64)}`;
const INDEX = `sha256:${'c'.repeat(64)}`;
const STALE_INDEX = `sha256:${'d'.repeat(64)}`;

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

  describe('multi-arch approvals', () => {
    const multiArch = () => approved({ digest: APPROVED, indexDigest: INDEX });

    test('accepts the manifest list digest a pull by tag records locally', () => {
      expect(() =>
        assertApprovedDigest(multiArch(), `registry/acme/web:2.0.0@${INDEX}`, false),
      ).not.toThrow();
    });

    test('accepts the approved platform digest', () => {
      expect(() =>
        assertApprovedDigest(multiArch(), `registry/acme/web:2.0.0@${APPROVED}`, false),
      ).not.toThrow();
    });

    test('rejects an index digest from an older candidate', () => {
      expect(() =>
        assertApprovedDigest(multiArch(), `registry/acme/web:2.0.0@${STALE_INDEX}`, false),
      ).toThrow(ApprovedDigestMismatchError);
    });

    test('does not accept the index digest when the approval recorded none', () => {
      expect(() =>
        assertApprovedDigest(approved(), `registry/acme/web:2.0.0@${INDEX}`, false),
      ).toThrow(ApprovedDigestMismatchError);
    });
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
