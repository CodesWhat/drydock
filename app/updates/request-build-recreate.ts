import crypto from 'node:crypto';
import { recordAuditEvent } from '../api/audit-events.js';
import type { BuildRecreatePlan } from '../image-builds/recreate.js';
import logger from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import type { AuditEntry } from '../model/audit.js';
import type { Container } from '../model/container.js';
import { getContainer } from '../store/container.js';
import * as updateOperationStore from '../store/update-operation.js';
import type { BuiltImageUpdateRequest } from '../triggers/providers/docker/ContainerUpdateExecutor.js';
import type Docker from '../triggers/providers/docker/Docker.js';
import { getErrorMessage } from '../util/error.js';
import {
  type AcceptedContainerUpdateRequest,
  admitContainerForSource,
  assertNoHardUpdateBlocker,
  createAcceptedContainerUpdateRequest,
  type ResolvedUpdateTrigger,
  resolveUpdateTrigger,
  runAcceptedContainerUpdates,
  UpdateRequestError,
} from './request-update.js';

const log = logger.child({ component: 'updates.request-build-recreate' });

const AUDIT_STATUS: Record<string, AuditEntry['status']> = {
  accepted: 'info',
  succeeded: 'success',
  dryrun: 'info',
  queued: 'info',
  'in-progress': 'info',
};

export type BuildRecreateOutcome =
  | { containerId: string; name: string; operationId: string }
  | { containerId: string; name: string; error: string };

interface BuildRecreateRequest {
  plan: BuildRecreatePlan;
  validate: BuiltImageUpdateRequest['validate'];
  actor: string;
}

type RecreateTrigger = ResolvedUpdateTrigger & Pick<Docker, 'recreateFromBuild'>;

/** One audit row per container for each step of a recreation from a build. */
export function auditBuildRecreate(
  container: Container,
  operationId: string,
  result: string,
  actor?: string,
): void {
  const marker = container.buildRecreate!;
  recordAuditEvent({
    action: 'container-update',
    status: AUDIT_STATUS[result] ?? 'error',
    container,
    containerImage: marker.tag,
    fromVersion: container.image.id,
    toVersion: marker.imageId,
    details: `build=${marker.buildId} operation=${operationId} result=${result}`,
    ...(actor ? { actor } : {}),
  });
}

function resolveRecreateTrigger(container: Container): RecreateTrigger {
  const selected = resolveUpdateTrigger(container, {});
  if (selected.type !== 'docker') {
    throw new UpdateRequestError(
      409,
      `Recreating from a build needs a native Docker action, and ${selected.getId()} updates this container`,
    );
  }
  // Resolved again as a named action, which applies its include and exclude policy.
  return resolveUpdateTrigger(container, { trigger: selected }) as RecreateTrigger;
}

/** The manual update gates, with the finished build as the candidate. */
function prepareBuildRecreate(plan: BuildRecreatePlan, containerId: string) {
  const stored = getContainer(containerId);
  if (!stored) {
    throw new UpdateRequestError(404, 'The selected container no longer exists');
  }
  const container = admitContainerForSource(stored, 'manual');
  // Blockers about the registry candidate say nothing about this image, which gets its own
  // security gate once it is pinned. The container's own blockers still hold.
  assertNoHardUpdateBlocker({
    ...container,
    result: { tag: plan.imageId },
    security: undefined,
    updateRollback: undefined,
  });
  const trigger = resolveRecreateTrigger(container);
  const { buildId, imageId, tag } = plan;
  return {
    container: { ...container, buildRecreate: { buildId, imageId, tag } },
    trigger,
  };
}

function checkTarget(plan: BuildRecreatePlan, target: BuildRecreatePlan['targets'][number]) {
  try {
    return { target, prepared: prepareBuildRecreate(plan, target.id) };
  } catch (error: unknown) {
    if (!(error instanceof UpdateRequestError)) {
      throw error;
    }
    return { target, error: error.message };
  }
}

/**
 * Admit each selected container and recreate the accepted ones in dependency order. The
 * caller has already validated the whole selection against the build.
 */
export function requestBuildRecreate({
  plan,
  validate,
  actor,
}: BuildRecreateRequest): BuildRecreateOutcome[] {
  const checked = plan.targets.map((target) => checkTarget(plan, target));
  const queueTotal = checked.filter(({ prepared }) => prepared).length;
  const batchId = queueTotal > 1 ? crypto.randomUUID() : undefined;
  const accepted: AcceptedContainerUpdateRequest[] = [];

  const outcomes = checked.map(({ target, prepared, error }): BuildRecreateOutcome => {
    const identity = { containerId: target.id, name: target.name };
    if (!prepared) {
      return { ...identity, error: error! };
    }
    const request = createAcceptedContainerUpdateRequest(
      prepared,
      batchId ? { batchId, queuePosition: accepted.length + 1, queueTotal } : undefined,
    );
    accepted.push({
      ...request,
      alwaysRecreate: true,
      trigger: {
        type: 'docker',
        trigger: (container, runtimeContext) =>
          prepared.trigger.recreateFromBuild(container, { plan, validate }, runtimeContext),
      },
    });
    auditBuildRecreate(request.container, request.operationId, 'accepted', actor);
    return { ...identity, operationId: request.operationId };
  });

  void runAcceptedContainerUpdates(accepted)
    .catch((error: unknown) => {
      log.warn(
        `Recreation from build ${sanitizeLogParam(plan.buildId)} failed: ${sanitizeLogParam(getErrorMessage(error), 500)}`,
      );
    })
    .finally(() => {
      for (const { container, operationId } of accepted) {
        const operation = updateOperationStore.getOperationById(operationId);
        const result = operation?.phase === 'dryrun' ? 'dryrun' : operation?.status;
        auditBuildRecreate(container, operationId, result ?? 'unknown', actor);
      }
    });

  return outcomes;
}
