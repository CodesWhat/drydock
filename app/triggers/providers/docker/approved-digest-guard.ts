import type { Container } from '../../../model/container.js';
import { fullName } from '../../../model/container.js';
import { isImmutableDigest } from '../../../security/digest.js';
import * as auditStore from '../../../store/audit.js';

/**
 * Raised when an update an operator approved from the queue would install a different image
 * than the digest they approved. The install is aborted before anything is recreated.
 */
export class ApprovedDigestMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApprovedDigestMismatchError';
  }
}

type ApprovedDigestGuardContainer = Pick<Container, 'name' | 'image' | 'approvedDigest'> &
  Partial<Pick<Container, 'watcher' | 'agent'>>;

function pulledDigestOf(imageIdentity: string | undefined): string | undefined {
  const separatorIndex = imageIdentity?.lastIndexOf('@') ?? -1;
  return separatorIndex >= 0 ? imageIdentity?.slice(separatorIndex + 1) : undefined;
}

/**
 * An approval names one candidate digest, but the update pulls by tag, so a publisher who moves
 * the tag between the approval and the pull would get different content installed than the
 * operator saw. After the pull, require that the digest that arrived is the approved one. A
 * moved tag, or a pull that cannot be tied to a digest at all, aborts this install and is
 * audited; the next watch cycle offers the new candidate for its own approval.
 *
 * Only a dispatch carrying an approved digest is checked: a tag-only approval (the digest
 * lookup failed when the row was minted) names no digest to bind, and a caller that names the
 * image itself (a rollback, a refresh) is deploying what it chose.
 */
export function assertApprovedDigest(
  container: ApprovedDigestGuardContainer | undefined,
  imageIdentity: string | undefined,
  callerNamedImage: boolean,
): void {
  const approved = container?.approvedDigest;
  if (!container || callerNamedImage || !approved || !isImmutableDigest(approved.digest)) {
    return;
  }
  const pulled = pulledDigestOf(imageIdentity);
  // A pull by tag records the manifest list's digest locally when the image is multi-arch, and
  // the platform manifest's when it is not. Either is the content that was approved; anything
  // else, including an index digest this candidate never had, is a retag.
  if (
    pulled !== undefined &&
    (pulled === approved.digest ||
      (isImmutableDigest(approved.indexDigest) && pulled === approved.indexDigest))
  ) {
    return;
  }
  const detail = pulled
    ? `pulled digest ${pulled} is not the approved digest ${approved.digest}`
    : `the pulled digest could not be determined to compare with the approved digest ${approved.digest}`;
  auditStore.insertAudit({
    id: '',
    timestamp: new Date().toISOString(),
    action: 'auto-update-blocked',
    containerName: fullName(container as Container),
    containerImage: container.image?.name,
    status: 'error',
    details: `Approved digest mismatch: ${detail}; install aborted`,
  });
  throw new ApprovedDigestMismatchError(
    `Approved update: ${detail}. The update was not installed; the new digest needs its own approval.`,
  );
}
