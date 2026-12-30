import { recordAuditEvent } from '../api/audit-events.js';
import { shortImageId } from '../image-builds/recreate-reference.js';
import logger from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import type { AuditEntry } from '../model/audit.js';
import type { Container } from '../model/container.js';
import { getErrorMessage } from '../util/error.js';

const log = logger.child({ component: 'updates.build-recreate-audit' });

const AUDIT_STATUS: Record<string, AuditEntry['status']> = {
  accepted: 'info',
  succeeded: 'success',
  dryrun: 'info',
};

/** One audit row per container for each step of a recreation from a build. */
export function auditBuildRecreate(
  container: Container,
  operationId: string,
  result: string,
): void {
  const marker = container.buildRecreate!;
  recordAuditEvent({
    action: 'container-update',
    status: AUDIT_STATUS[result] ?? 'error',
    container,
    containerImage: marker.tag,
    fromVersion: shortImageId(container.image.id!),
    toVersion: shortImageId(marker.imageId),
    details: `build=${marker.buildId} operation=${operationId} result=${result}`,
    actor: marker.actor,
  });
}

/**
 * The final result, written as the operation turns terminal. A write failure is logged:
 * the operation has ended whether or not the row could be stored.
 */
export function auditBuildRecreateResult(operation: {
  id: string;
  status: string;
  phase: string;
  container?: Container;
}): void {
  const { container, id, phase, status } = operation;
  if (!container?.buildRecreate) {
    return;
  }
  try {
    auditBuildRecreate(container, id, phase === 'dryrun' ? 'dryrun' : status);
  } catch (error: unknown) {
    log.warn(
      `Unable to audit the recreation of ${sanitizeLogParam(container.name)}: ${sanitizeLogParam(getErrorMessage(error), 500)}`,
    );
  }
}
