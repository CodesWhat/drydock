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

/**
 * Where to pull a digest-bound approval from. Pulling the mutable tag leaves the daemon to pick a
 * platform entry from whatever index the tag points at, and its pick can differ from the one the
 * approved digest came from. Pulling `repo@digest` removes the index from the decision; the tag is
 * then pointed at that image so every later step that reads the tag sees the approved content.
 * Undefined when there is nothing to bind: no approved digest, or an image reference that is
 * already a digest or carries no tag to restore.
 */
export function approvedDigestPullTarget(
  container: Pick<Container, 'approvedDigest'> | undefined,
  newImage: string,
): { pullReference: string; repo: string; tag: string } | undefined {
  const approved = container?.approvedDigest;
  if (!approved || !isImmutableDigest(approved.digest) || newImage.includes('@')) {
    return undefined;
  }
  const tagSeparator = newImage.lastIndexOf(':');
  if (tagSeparator <= newImage.lastIndexOf('/') || tagSeparator === newImage.length - 1) {
    return undefined;
  }
  const repo = newImage.slice(0, tagSeparator);
  return {
    pullReference: `${repo}@${approved.digest}`,
    repo,
    tag: newImage.slice(tagSeparator + 1),
  };
}

function pulledDigestOf(imageIdentity: string | undefined): string | undefined {
  const separatorIndex = imageIdentity?.lastIndexOf('@') ?? -1;
  return separatorIndex >= 0 ? imageIdentity?.slice(separatorIndex + 1) : undefined;
}

/**
 * An approval names one candidate digest. The pull fetches that digest (see
 * `approvedDigestPullTarget`), and this is the backstop: require that the digest that arrived is
 * the approved one, so a pull that fell back to the mutable tag cannot install other content. A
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
  // The pull names the approved digest, so the daemon records exactly that one. A manifest list
  // digest is not accepted: it says nothing about which platform entry the daemon installed.
  if (pulled !== undefined && pulled === approved.digest) {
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
