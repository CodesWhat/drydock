import { getAgent } from '../agent/manager.js';
import type { ContainerLifecycleEventPayload } from '../event/index.js';
import type { Container } from '../model/container.js';
import { resolveEffectiveRollback } from '../model/rollback-auto.js';
import {
  computeUpdateEligibility,
  type UpdateEligibilityContext,
} from '../model/update-eligibility.js';
import { getContainerMaintenanceWindowOpen } from '../model/watcher-maintenance-window.js';
import * as registry from '../registry/index.js';
import { getUpdateMode } from '../store/settings.js';
import {
  getActiveOperationByContainerId,
  getActiveOperationByContainerIdentity,
} from '../store/update-operation.js';
import { isSelfUpdateAvailable } from '../triggers/providers/docker/self-update-availability.js';
import { getImagePreloadView } from '../updates/image-preload-state.js';

/**
 * Exported so the approvals API can compute a row's live eligibility through exactly the
 * context the container surfaces use. The queue must never disagree with the Update button
 * about the same container, and re-deriving the active-operation, maintenance-window and
 * agent-registration lookups here is how that drift would start.
 */
export function buildEligibilityContext(container: Container): UpdateEligibilityContext {
  const registryState = registry.getState();
  return {
    triggers: registryState.trigger,
    updateMode: getUpdateMode(),
    isSelfUpdateAvailable: isSelfUpdateAvailable(container),
    maintenanceWindowOpen: getContainerMaintenanceWindowOpen(container, registryState.watcher),
    isAgentPendingRegistration: (agentName) =>
      getAgent(agentName ?? '')?.isRegisteringComponents === true,
    getActiveOperation: (c: Container) => {
      const byId = getActiveOperationByContainerId(c.id);
      // Scoped by identity so cross-agent same-named ops don't pollute enrichment (issue #411).
      const byIdentity = byId ? undefined : getActiveOperationByContainerIdentity(c.identityKey);
      const matched = byId ?? byIdentity;
      // Stryker disable next-line ConditionalExpression: a truthy non-object has no string id, so the `!id` return below gives undefined for it too.
      if (!matched || typeof matched !== 'object') return undefined;
      const m = matched as unknown as Record<string, unknown>;
      const id = typeof m.id === 'string' ? m.id : undefined;
      const status = m.status === 'queued' || m.status === 'in-progress' ? m.status : undefined;
      if (!id || !status) return undefined;
      return {
        id,
        status,
        updatedAt: typeof m.updatedAt === 'string' ? m.updatedAt : undefined,
      };
    },
  };
}

export function enrichContainerLifecyclePayloadWithEligibility(
  payload: ContainerLifecycleEventPayload,
): ContainerLifecycleEventPayload {
  // Stryker disable next-line ConditionalExpression: a truthy non-object payload has no string id, so the `typeof payload.id` operand returns the payload unchanged anyway.
  if (!payload || typeof payload !== 'object' || typeof payload.id !== 'string') {
    return payload;
  }
  try {
    const container = payload as unknown as Container;
    const eligibility = computeUpdateEligibility(container, buildEligibilityContext(container));
    const imagePreload = getImagePreloadView(container);
    return {
      ...payload,
      updateEligibility: eligibility,
      effectiveRollback: resolveEffectiveRollback(container),
      ...(imagePreload ? { imagePreload } : {}),
    };
  } catch {
    return payload;
  }
}
