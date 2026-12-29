import type { Container } from '../../../model/container.js';
import { fullName } from '../../../model/container.js';
import { isImmutableDigest } from '../../../security/digest.js';
import * as auditStore from '../../../store/audit.js';

/**
 * Raised when an update admitted through the security fast lane would install a different
 * image than the one that qualified. The install is aborted before anything is recreated.
 */
export class FastLaneDigestMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FastLaneDigestMismatchError';
  }
}

/**
 * Raised when an update admitted under an enforced maturity policy would install a digest other
 * than the candidate that cleared it. The install is aborted before anything is recreated.
 */
export class MaturityDigestMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MaturityDigestMismatchError';
  }
}

type FastLaneGuardContainer = Pick<Container, 'name' | 'image' | 'result' | 'securityFastLane'> &
  Partial<Pick<Container, 'watcher' | 'agent' | 'updatePolicy' | 'maturityAdmission'>>;

function pulledDigestOf(imageIdentity: string | undefined): string | undefined {
  const separatorIndex = imageIdentity?.lastIndexOf('@') ?? -1;
  return separatorIndex >= 0 ? imageIdentity?.slice(separatorIndex + 1) : undefined;
}

/**
 * The fast lane qualified one candidate digest, but the update pulls by tag. After the pull,
 * require that the digest that actually arrived is the one that qualified. A retag in between
 * (or a pull that cannot be tied to a digest at all) aborts this install and is audited; the
 * next watch cycle finds the new candidate and sends it through the normal holds.
 *
 * Only containers carrying the fast lane flag are checked, and only on the update path:
 * a caller that names the image itself (a rollback, a refresh) is deploying what it chose.
 */
export function assertFastLaneDigest(
  container: FastLaneGuardContainer | undefined,
  imageIdentity: string | undefined,
  callerNamedImage: boolean,
): void {
  if (!container?.securityFastLane || callerNamedImage) {
    return;
  }
  const qualified = container.result?.digest;
  const indexDigest = container.result?.indexDigest;
  const pulled = pulledDigestOf(imageIdentity);
  // A pull by tag records the manifest list's digest locally when the image is multi-arch, and
  // the platform manifest's when it is not. Either is the content that qualified; anything
  // else, including a digest this candidate never had, is a retag.
  if (
    pulled !== undefined &&
    (pulled === qualified || (isImmutableDigest(indexDigest) && pulled === indexDigest))
  ) {
    return;
  }
  const detail = pulled
    ? `pulled digest ${pulled} does not match the qualifying candidate ${qualified}`
    : `the pulled digest could not be determined to compare with the qualifying candidate ${qualified}`;
  auditStore.insertAudit({
    id: '',
    timestamp: new Date().toISOString(),
    action: 'security-fast-lane',
    containerName: fullName(container as Container),
    containerImage: container.image?.name,
    status: 'error',
    details: `Security fast lane digest mismatch: ${detail}; install aborted`,
  });
  throw new FastLaneDigestMismatchError(
    `Security fast lane: ${detail}. The update was not installed and will be re-evaluated on the next scan.`,
  );
}

/** The candidate an enforced maturity policy holds this install to, if any. */
function maturityBoundDigest(
  container: FastLaneGuardContainer,
): { admitted: string; indexDigest?: string } | undefined {
  // An agent-hosted container carries the controller's admission, which is the decision that
  // actually cleared the candidate: the agent's own record can hold a different policy (the
  // controller's override and group layers never reach it) or a digest its watcher rescanned
  // after admission. Without one, the container's own policy and recorded candidate decide.
  const admission = container.maturityAdmission;
  if (admission === undefined && container.updatePolicy?.maturityMode !== 'mature') {
    return undefined;
  }
  const admitted = admission ? admission.digest : container.result?.digest;
  if (!isImmutableDigest(admitted)) {
    return undefined;
  }
  const indexDigest = admission ? admission.indexDigest : container.result?.indexDigest;
  return { admitted, indexDigest };
}

/** Whether `assertAdmittedDigest` would hold this container's pull to a candidate. */
export function isHeldToAdmittedDigest(container: FastLaneGuardContainer): boolean {
  return Boolean(container.securityFastLane) || maturityBoundDigest(container) !== undefined;
}

/**
 * Maturity is decided against the candidate the watcher recorded, but the update pulls by tag.
 * If the tag moved after admission, the digest that arrives has not been through the maturity
 * window at all: its own clock restarts on the next watch cycle (candidate identity changed).
 * Abort here, after the pull and before anything is renamed or recreated, so the running
 * deployment is left untouched.
 *
 * Only an enforced policy (`maturityMode: 'mature'`, or an admission the controller attached)
 * and a real recorded digest are checked: a candidate with no immutable digest has nothing to
 * bind to. A pull whose digest could not be determined is left to the post-pull identity
 * binding policy, which already refuses or warns.
 */
function assertMaturityDigest(
  container: FastLaneGuardContainer,
  imageIdentity: string | undefined,
): void {
  const bound = maturityBoundDigest(container);
  if (!bound) {
    return;
  }
  const { admitted, indexDigest } = bound;
  const pulled = pulledDigestOf(imageIdentity);
  if (
    pulled === undefined ||
    pulled === admitted ||
    (isImmutableDigest(indexDigest) && pulled === indexDigest)
  ) {
    return;
  }
  const detail = `pulled digest ${pulled} is not the candidate ${admitted} that cleared the maturity policy`;
  auditStore.insertAudit({
    id: '',
    timestamp: new Date().toISOString(),
    action: 'auto-update-blocked',
    containerName: fullName(container as Container),
    containerImage: container.image?.name,
    status: 'error',
    details: `Maturity digest mismatch: ${detail}; install aborted`,
  });
  throw new MaturityDigestMismatchError(
    `Maturity policy: ${detail}. The update was not installed and the new digest will be evaluated from the start of its own maturity window on the next scan.`,
  );
}

/**
 * Post-pull check that the digest that arrived is the candidate that was admitted, for the
 * policies that admit a specific candidate: the security fast lane and the maturity gate.
 * A caller that names the image itself (a rollback, a refresh) is deploying what it chose.
 */
export function assertAdmittedDigest(
  container: FastLaneGuardContainer | undefined,
  imageIdentity: string | undefined,
  callerNamedImage: boolean,
): void {
  if (!container || callerNamedImage) {
    return;
  }
  if (container.securityFastLane) {
    assertFastLaneDigest(container, imageIdentity, callerNamedImage);
    // The fast lane lifts the maturity hold on the container's own record. A controller
    // admission is a separate decision about a specific candidate, so it is still checked.
    if (container.maturityAdmission === undefined) {
      return;
    }
  }
  assertMaturityDigest(container, imageIdentity);
}
