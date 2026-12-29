/**
 * Update operations started in the demo. Each one is queued, pulls, then
 * succeeds on its own timers, so a finished update rewrites its container
 * whether or not anything polls the operation.
 */

import type { ApiContainerUpdateOperation } from '@/types/api';
import type { AuditEntry } from '@/utils/audit-helpers';
import { publishDemoEvent } from '../events';
import { recordAuditEntry } from './audit';
import { containers } from './containers';
import { clearRecordedRuns, recordRun } from './history';

export type DemoContainer = (typeof containers)[number];

const QUEUED_MS = 1_000;
const IN_PROGRESS_MS = 4_000;
const OPERATOR_CANCELLED = 'Cancelled by operator';

interface StoredOperation {
  id: string;
  containerId: string;
  containerName: string;
  fromVersion: string;
  toVersion: string;
  restartOnly: boolean;
  /** Set when a restart recreates the container from another local image. */
  imageId?: string;
  createdAtMs: number;
  timers: Array<ReturnType<typeof setTimeout>>;
  settled?: boolean;
  cancelledAtMs?: number;
}

/** An image ID as the server records it in a recreation's versions. */
function shortImageId(imageId: string): string {
  return imageId.slice(0, 19);
}

const operations = new Map<string, StoredOperation>();
let operationCounter = 0;

function view(op: StoredOperation): ApiContainerUpdateOperation {
  const base = {
    id: op.id,
    kind: 'container-update' as const,
    containerId: op.containerId,
    containerName: op.containerName,
    fromVersion: op.fromVersion,
    toVersion: op.toVersion,
    createdAt: new Date(op.createdAtMs).toISOString(),
  };
  if (op.cancelledAtMs !== undefined) {
    const at = new Date(op.cancelledAtMs).toISOString();
    return {
      ...base,
      status: 'rolled-back',
      phase: 'rolled-back',
      rollbackReason: 'cancelled',
      lastError: OPERATOR_CANCELLED,
      updatedAt: at,
      completedAt: at,
    };
  }
  const age = Date.now() - op.createdAtMs;
  if (age < QUEUED_MS) {
    return { ...base, status: 'queued', phase: 'queued', updatedAt: base.createdAt };
  }
  if (age < IN_PROGRESS_MS) {
    return {
      ...base,
      status: 'in-progress',
      phase: 'pulling',
      updatedAt: new Date(op.createdAtMs + QUEUED_MS).toISOString(),
    };
  }
  const done = new Date(op.createdAtMs + IN_PROGRESS_MS).toISOString();
  return { ...base, status: 'succeeded', phase: 'succeeded', updatedAt: done, completedAt: done };
}

function publishChange(op: StoredOperation): void {
  const { id, ...rest } = view(op);
  publishDemoEvent('update-operation-changed', { operationId: id, ...rest });
}

function moveToNewTag(container: DemoContainer, tag: string): void {
  container.image.tag.value = tag;
  container.updateAvailable = false;
  delete container.result;
  delete container.updateKind;
  delete container.updateDetectedAt;
  // The scan of the candidate image is now the scan of the running one.
  container.security.scan = container.security.updateScan ?? container.security.scan;
  container.security.updateScan = undefined;
}

/** Apply a successful operation to its container. Safe to call repeatedly. */
function settle(op: StoredOperation): void {
  if (op.settled || op.cancelledAtMs !== undefined) return;
  op.settled = true;
  const container = containers.find((candidate) => candidate.id === op.containerId);
  if (!container || op.restartOnly) {
    publishChange(op);
    if (container && op.imageId) {
      Object.assign(container.image, { id: op.imageId });
      publishDemoEvent('container-updated', container);
    }
    return;
  }
  const semverDiff = container.updateKind?.semverDiff as AuditEntry['semverDiff'];
  moveToNewTag(container, op.toVersion);
  const finished = view(op);
  recordRun(finished, container.image.name);
  recordAuditEntry({
    id: `aud-${op.id}`,
    timestamp: finished.completedAt as string,
    action: 'update-applied',
    containerName: op.containerName,
    containerImage: container.image.name,
    fromVersion: op.fromVersion,
    toVersion: op.toVersion,
    updateKind: 'tag',
    semverDiff,
    triggerName: 'docker.local',
    status: 'success',
    details: `Updated ${op.containerName} from ${op.fromVersion} to ${op.toVersion}`,
  });
  publishChange(op);
  publishDemoEvent('update-applied', {
    operationId: op.id,
    containerId: op.containerId,
    containerName: op.containerName,
    imageName: container.image.name,
    fromVersion: op.fromVersion,
    toVersion: op.toVersion,
    timestamp: finished.completedAt,
  });
  publishDemoEvent('container-updated', container);
}

export function viewOperation(op: StoredOperation): ApiContainerUpdateOperation {
  if (Date.now() - op.createdAtMs >= IN_PROGRESS_MS) settle(op);
  return view(op);
}

export function getOperation(id: string): StoredOperation | undefined {
  return operations.get(id);
}

export function allOperations(): StoredOperation[] {
  return [...operations.values()];
}

/** The answer the real API gives when it will not queue an update, if any. */
export function updateRejection(
  container: DemoContainer,
  restartOnly = false,
): { statusCode: number; message: string } | undefined {
  for (const op of operations.values()) {
    if (op.containerId !== container.id) continue;
    const { status } = viewOperation(op);
    if (status === 'queued' || status === 'in-progress') {
      const state = status === 'queued' ? 'queued' : 'in progress';
      return { statusCode: 409, message: `Container update already ${state}` };
    }
  }
  if (!restartOnly && !(container.updateAvailable && container.result?.tag)) {
    return { statusCode: 400, message: 'No update available for this container' };
  }
  return undefined;
}

export function startOperation(
  container: DemoContainer,
  restartOnly = false,
  imageId?: string,
): string {
  operationCounter += 1;
  const id = `demo-op-${container.name}-${operationCounter}`;
  const current = container.image.tag.value;
  // A recreation moves between images, not tags. Seeded containers carry no image ID.
  const versions = imageId
    ? {
        fromVersion: shortImageId(
          (container.image as { id?: string }).id ?? `sha256:${container.id}`,
        ),
        toVersion: shortImageId(imageId),
      }
    : {
        fromVersion: current,
        toVersion: restartOnly ? current : (container.result?.tag ?? current),
      };
  const op: StoredOperation = {
    id,
    containerId: container.id,
    containerName: container.name,
    ...versions,
    restartOnly,
    imageId,
    createdAtMs: Date.now(),
    timers: [],
  };
  operations.set(id, op);
  publishChange(op);
  op.timers = [
    setTimeout(() => publishChange(op), QUEUED_MS),
    setTimeout(() => settle(op), IN_PROGRESS_MS),
  ];
  return id;
}

export function cancelOperation(op: StoredOperation): void {
  for (const timer of op.timers) clearTimeout(timer);
  op.cancelledAtMs = Date.now();
  publishChange(op);
}

/** Forget every operation and the history it left. Used between tests. */
export function resetOperations(): void {
  for (const op of operations.values()) {
    for (const timer of op.timers) clearTimeout(timer);
  }
  operations.clear();
  clearRecordedRuns();
}
