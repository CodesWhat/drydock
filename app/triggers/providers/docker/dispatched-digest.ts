import type { Container, DispatchedDigest } from '../../../model/container.js';
import { fullName } from '../../../model/container.js';
import { isImmutableDigest } from '../../../security/digest.js';
import * as auditStore from '../../../store/audit.js';

/**
 * Raised when an agent pulled a digest other than the one the controller dispatched. The install
 * is aborted before anything is recreated, so the running container is left untouched.
 */
export class DispatchedDigestMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DispatchedDigestMismatchError';
  }
}

/**
 * The candidate digest the controller dispatches with an update to an agent. The agent re-reads
 * its own record and pulls by tag, so without this the tag can move between the controller's
 * check and the agent's pull and the agent installs content nobody approved.
 *
 * Undefined when there is nothing to bind: the candidate carries no immutable digest (a tag-only
 * update), or the dispatch already names a digest through an approval, which holds the install
 * to the approved digest instead and can legitimately differ from the candidate recorded now.
 */
export function resolveDispatchedDigest(
  container: Pick<Container, 'result' | 'approvedDigest'>,
): DispatchedDigest | undefined {
  if (container.approvedDigest) {
    return undefined;
  }
  const digest = container.result?.digest;
  if (!isImmutableDigest(digest)) {
    return undefined;
  }
  const indexDigest = container.result?.indexDigest;
  return isImmutableDigest(indexDigest) ? { digest, indexDigest } : { digest };
}

/**
 * Read a dispatched digest off a remote payload. The sender is the controller, but the value is
 * still request input, so only the two known fields survive and each must be a real digest.
 */
export function parseDispatchedDigest(value: unknown): DispatchedDigest | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const { digest, indexDigest } = value as Record<string, unknown>;
  if (!isImmutableDigest(digest)) {
    return undefined;
  }
  return isImmutableDigest(indexDigest) ? { digest, indexDigest } : { digest };
}

type DispatchedDigestGuardContainer = Pick<Container, 'name' | 'image'> &
  Partial<Pick<Container, 'watcher' | 'agent' | 'dispatchedDigest'>>;

function pulledDigestOf(imageIdentity: string | undefined): string | undefined {
  const separatorIndex = imageIdentity?.lastIndexOf('@') ?? -1;
  return separatorIndex >= 0 ? imageIdentity?.slice(separatorIndex + 1) : undefined;
}

/**
 * Post-pull check that the digest that arrived is the one the controller dispatched. A pull by
 * tag records the manifest list's digest locally when the image is multi-arch and the platform
 * manifest's when it is not, so either the dispatched manifest digest or its index digest is
 * the content the controller meant. Anything else is a retag: the install is aborted and audited,
 * and the next watch cycle offers the new candidate through the normal holds.
 *
 * Only a dispatch carrying a digest is checked (an older controller sends none, and a tag-only
 * update has none), and a caller that names the image itself (a rollback, a refresh) is
 * deploying what it chose. A pull whose digest could not be determined is left to the post-pull
 * identity binding policy, which already refuses or warns.
 */
export function assertDispatchedDigest(
  container: DispatchedDigestGuardContainer | undefined,
  imageIdentity: string | undefined,
  callerNamedImage: boolean,
): void {
  const dispatched = container?.dispatchedDigest;
  if (!container || callerNamedImage || !dispatched) {
    return;
  }
  const pulled = pulledDigestOf(imageIdentity);
  if (
    pulled === undefined ||
    pulled === dispatched.digest ||
    (dispatched.indexDigest !== undefined && pulled === dispatched.indexDigest)
  ) {
    return;
  }
  const detail = `pulled digest ${pulled} is not the digest ${dispatched.digest} the controller dispatched`;
  auditStore.insertAudit({
    id: '',
    timestamp: new Date().toISOString(),
    action: 'auto-update-blocked',
    containerName: fullName(container as Container),
    containerImage: container.image?.name,
    status: 'error',
    details: `Dispatched digest mismatch: ${detail}; install aborted`,
  });
  throw new DispatchedDigestMismatchError(
    `Agent update: ${detail}. The update was not installed and the new digest will be evaluated on the next scan.`,
  );
}
