import type { Container, MaturityAdmission } from '../../../model/container.js';
import { isImmutableDigest } from '../../../security/digest.js';

/**
 * The candidate an enforced maturity policy admitted, in the shape that travels to an agent.
 * Only `maturityMode: 'mature'` and a real recorded digest admit anything: a candidate with no
 * immutable digest has nothing to bind a later pull to.
 */
export function resolveMaturityAdmission(
  container: Pick<Container, 'updatePolicy' | 'result'>,
): MaturityAdmission | undefined {
  if (container.updatePolicy?.maturityMode !== 'mature') {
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
 * Read an admission off a remote payload. The sender is the controller, but the value is still
 * request input, so only the two known fields survive and each must be a real digest.
 */
export function parseMaturityAdmission(value: unknown): MaturityAdmission | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const { digest, indexDigest } = value as Record<string, unknown>;
  if (!isImmutableDigest(digest)) {
    return undefined;
  }
  return isImmutableDigest(indexDigest) ? { digest, indexDigest } : { digest };
}
