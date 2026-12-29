import crypto from 'node:crypto';
import { getCrossHostOrderingEnabled } from '../configuration/index.js';
import { buildDependencyGraph } from '../dependencies/dependency-graph.js';
import { conflict } from '../image-builds/errors.js';
import type { BuildRecreatePlan } from '../image-builds/recreate.js';
import logger from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import {
  type Container,
  hasRegistryCopy,
  REGISTRY_DIGEST_REQUIRED_MESSAGE,
  requiresRegistryDigest,
} from '../model/container.js';
import { getContainer } from '../store/container.js';
import * as updateOperationStore from '../store/update-operation.js';
import type { BuiltImageUpdateRequest } from '../triggers/providers/docker/ContainerUpdateExecutor.js';
import type Docker from '../triggers/providers/docker/Docker.js';
import { getErrorMessage } from '../util/error.js';
import { auditBuildRecreate } from './build-recreate-audit.js';
import {
  type AcceptedContainerUpdateRequest,
  admitContainerForSource,
  assertNoHardUpdateBlocker,
  createAcceptedContainerUpdateRequest,
  type ResolvedUpdateTrigger,
  rejectDependentsOfRejected,
  resolveUpdateTrigger,
  runAcceptedContainerUpdates,
  UpdateRequestError,
} from './request-update.js';

const log = logger.child({ component: 'updates.request-build-recreate' });

export type BuildRecreateOutcome =
  | { containerId: string; name: string; operationId: string }
  | { containerId: string; name: string; error: string };

interface BuildRecreateRequest {
  plan: BuildRecreatePlan;
  validate: BuiltImageUpdateRequest['validate'];
  actor: string;
}

type RecreateTrigger = ResolvedUpdateTrigger &
  Pick<Docker, 'recreateFromBuild' | 'getRollbackConfig' | 'isScanGateActive'>;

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

/** Whether this recreation scans the built image, which then stands on its own verdict. */
async function isBuiltImageScanned(containerId: string): Promise<boolean> {
  const stored = getContainer(containerId);
  if (!stored?.security) {
    return false;
  }
  try {
    return await resolveRecreateTrigger(stored).isScanGateActive(stored);
  } catch (error: unknown) {
    if (!(error instanceof UpdateRequestError)) {
      throw error;
    }
    // No usable action: admission refuses the container and says why.
    return false;
  }
}

/** A watch that would be skipped without a word is refused instead. */
function assertRollbackWatchHonoured(container: Container, trigger: RecreateTrigger): void {
  if (hasRegistryCopy(container)) {
    return;
  }
  const { autoRollback, livenessWindow = 0 } = trigger.getRollbackConfig(container);
  const watches = [
    ...(autoRollback ? [['dd.rollback.auto', 'false']] : []),
    ...(livenessWindow > 0 ? [['dd.rollback.liveness', '0']] : []),
  ];
  if (watches.length === 0) {
    return;
  }
  const labels = watches.map(([label]) => label).join(' and ');
  const remedy = watches.map(([label, off]) => `${label}=${off}`).join(' and ');
  throw new UpdateRequestError(
    409,
    `Can't honour ${labels}: the image this container runs has no registry copy, so there is nothing to roll back to. Set ${remedy} on the container to recreate it without that watch`,
  );
}

/** Whether any hard blocker holds it. A check that fails counts as holding it. */
function isHardBlocked(container: Container): boolean {
  try {
    assertNoHardUpdateBlocker(container);
    return false;
  } catch {
    return true;
  }
}

/** The manual update gates, with the finished build as the candidate. */
function prepareBuildRecreate(
  plan: BuildRecreatePlan,
  containerId: string,
  scanned: boolean,
  ownOperationId?: string,
) {
  const stored = getContainer(containerId);
  if (!stored) {
    throw new UpdateRequestError(404, 'The selected container no longer exists');
  }
  const container = admitContainerForSource(stored, 'manual', ownOperationId);
  // Blockers about the registry candidate say nothing about this image. Scan results are
  // set aside only when this image gets its own security gate once it is pinned.
  const candidate = { ...container, result: { tag: plan.imageId }, updateRollback: undefined };
  assertNoHardUpdateBlocker(scanned ? { ...candidate, security: undefined } : candidate);
  if (requiresRegistryDigest(container)) {
    throw new UpdateRequestError(409, REGISTRY_DIGEST_REQUIRED_MESSAGE);
  }
  const trigger = resolveRecreateTrigger(container);
  assertRollbackWatchHonoured(container, trigger);
  // A blocker set aside is only answered by scanning the built image.
  const scanRequired = scanned && isHardBlocked(candidate);
  return { container, trigger, scanRequired };
}

/**
 * Run under the update lock: what allowed the request may have changed while it waited.
 * Answers whether the built image now has to be scanned.
 */
async function recheckBuildRecreate(
  plan: BuildRecreatePlan,
  containerId: string,
  operationId: string,
  captured: RecreateTrigger,
): Promise<boolean> {
  const scanned = await isBuiltImageScanned(containerId);
  // The executor would reopen a closed row and run it.
  const status = updateOperationStore.getOperationById(operationId)?.status;
  if (status !== 'queued' && status !== 'in-progress') {
    throw new Error('This recreation was already closed');
  }
  try {
    const { trigger, scanRequired } = prepareBuildRecreate(plan, containerId, scanned, operationId);
    // A reload keeps the ID and replaces the instance, and the old one would run.
    if (trigger !== captured) {
      throw new Error('The update action for this container changed after it was accepted');
    }
    return scanRequired;
  } catch (error: unknown) {
    // A plain error, so a refusal is recorded as a failure and not as a duplicate update.
    throw new Error(getErrorMessage(error));
  }
}

function checkTarget(
  plan: BuildRecreatePlan,
  target: BuildRecreatePlan['targets'][number],
  actor: string,
  scanned: boolean,
) {
  try {
    const { container, trigger, scanRequired } = prepareBuildRecreate(plan, target.id, scanned);
    const { buildId, imageId, tag } = plan;
    const marked = { ...container, buildRecreate: { buildId, imageId, tag, actor } };
    return { target, prepared: { container: marked, trigger, scanRequired } };
  } catch (error: unknown) {
    if (!(error instanceof UpdateRequestError)) {
      throw error;
    }
    return { target, error: error.message };
  }
}

/** One gone since preflight would take the rejection of its dependents with it. */
function readSelection(plan: BuildRecreatePlan): Container[] {
  return plan.targets.map(({ id, name }) => {
    const container = getContainer(id);
    if (!container) {
      throw conflict(`Selected container ${name} no longer exists, so nothing was recreated`);
    }
    return container;
  });
}

/** Check the whole selection, then drop what depends on a selected container that failed. */
function checkSelection(plan: BuildRecreatePlan, actor: string, scanned: boolean[]) {
  const selected = readSelection(plan);
  const checked = plan.targets.map((target, index) =>
    checkTarget(plan, target, actor, scanned[index]),
  );
  const { edges } = buildDependencyGraph(selected, {
    crossHostOrdering: getCrossHostOrderingEnabled(),
  });
  const { blocked } = rejectDependentsOfRejected(
    checked.flatMap(({ prepared }) => prepared ?? []),
    selected.filter((_container, index) => 'error' in checked[index]),
    edges,
    (upstream) => upstream.name,
  );
  const blockedById = new Map(blocked.map(({ container, message }) => [container.id, message]));
  return checked.map((entry) => {
    const error = blockedById.get(entry.target.id);
    return error ? { target: entry.target, error } : entry;
  });
}

/** Close the rows of a selection that could not be recorded in full, so it can be retried. */
function abandonAccepted(operationIds: readonly string[], cause: unknown): void {
  const lastError = `The recreation could not be recorded: ${getErrorMessage(cause)}`;
  for (const operationId of operationIds) {
    // Let go even if it cannot be closed, so that it can still expire.
    updateOperationStore.releaseRecreation(operationId);
    try {
      // The insert that threw may have failed before saving anything.
      if (!updateOperationStore.getOperationById(operationId)) {
        continue;
      }
      updateOperationStore.markOperationTerminal(operationId, {
        status: 'failed',
        phase: 'failed',
        lastError,
      });
    } catch (error: unknown) {
      log.warn(
        `Unable to close recreation ${sanitizeLogParam(operationId)}: ${sanitizeLogParam(getErrorMessage(error), 500)}`,
      );
    }
  }
}

/**
 * Admit each selected container and recreate the accepted ones in dependency order. The
 * caller has already validated the whole selection against the build.
 */
export async function requestBuildRecreate({
  plan,
  validate,
  actor,
}: BuildRecreateRequest): Promise<BuildRecreateOutcome[]> {
  // Asked first: nothing below awaits, so no other request can admit one of these
  // containers between its checks and its operation row.
  const scanned = await Promise.all(plan.targets.map(({ id }) => isBuiltImageScanned(id)));
  const checked = checkSelection(plan, actor, scanned);
  const queueTotal = checked.filter((entry) => 'prepared' in entry).length;
  const batchId = queueTotal > 1 ? crypto.randomUUID() : undefined;
  const accepted: AcceptedContainerUpdateRequest[] = [];
  // Named before each insert, which can fail after its row is saved.
  const attempted: string[] = [];
  // Held operations whose turn has not come yet.
  const undispatched = new Set<string>();

  const admit = (entry: (typeof checked)[number]): BuildRecreateOutcome => {
    const identity = { containerId: entry.target.id, name: entry.target.name };
    if (!('prepared' in entry)) {
      return { ...identity, error: entry.error };
    }
    const { prepared } = entry;
    const operationId = crypto.randomUUID();
    attempted.push(operationId);
    const request = createAcceptedContainerUpdateRequest(
      prepared,
      batchId ? { batchId, queuePosition: accepted.length + 1, queueTotal } : undefined,
      operationId,
    );
    updateOperationStore.holdRecreation(operationId);
    undispatched.add(operationId);
    // What admission required of the scan stays required, whatever the recheck finds now.
    const recheck = async () =>
      (await recheckBuildRecreate(plan, entry.target.id, operationId, prepared.trigger)) ||
      prepared.scanRequired;
    accepted.push({
      ...request,
      alwaysRecreate: true,
      trigger: {
        type: 'docker',
        // The marker names the admin, so it stays on the operation row and out of the
        // container copy that hooks, alerts and notifications see.
        trigger: async ({ buildRecreate: _marker, ...container }, runtimeContext) => {
          undispatched.delete(operationId);
          try {
            await prepared.trigger.recreateFromBuild(
              container,
              { plan, validate, recheck },
              runtimeContext,
            );
          } finally {
            updateOperationStore.releaseRecreation(operationId);
          }
        },
      },
    });
    auditBuildRecreate(request.container, operationId, 'accepted');
    return { ...identity, operationId };
  };

  let outcomes: BuildRecreateOutcome[];
  try {
    outcomes = checked.map(admit);
  } catch (error: unknown) {
    abandonAccepted(attempted, error);
    throw error;
  }

  void runAcceptedContainerUpdates(accepted)
    .catch((error: unknown) => {
      log.warn(
        `Recreation from build ${sanitizeLogParam(plan.buildId)} failed: ${sanitizeLogParam(getErrorMessage(error), 500)}`,
      );
    })
    .finally(() => {
      // A rejection starts no later wave, and each entry of the current one was dispatched
      // as it began, so whatever has not had its turn never will.
      for (const operationId of undispatched) {
        updateOperationStore.releaseRecreation(operationId);
      }
    });

  return outcomes;
}
