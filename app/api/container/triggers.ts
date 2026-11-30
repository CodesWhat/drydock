import type { Request, Response } from 'express';
import {
  type ActionPolicyAutoMode,
  type ActionPolicyTrigger,
  resolveForTrigger,
} from '../../model/action-policy.js';
import type { Container } from '../../model/container.js';
import {
  clearNotificationSkip,
  getNotificationSkipsForContainer,
} from '../../triggers/notification-skips.js';
import Trigger from '../../triggers/providers/Trigger.js';
import {
  getTriggerCategoryForType,
  requiresActionScope,
} from '../../triggers/trigger-category.js';
import { requestContainerUpdate, UpdateRequestError } from '../../updates/request-update.js';
import type { ApiComponent } from '../component.js';
import {
  areContainerActionsEnabled,
  CONTAINER_ACTIONS_DISABLED_MESSAGE,
} from '../container-update-dispatch.js';
import { getTriggerAssociationFailureReason } from '../docker-trigger.js';
import { sendErrorResponse } from '../error-response.js';
import { sanitizePreviewErrorReason } from '../preview-errors.js';
import { enforceApiKeyScope } from '../route-scopes.js';
import { doesTriggerMatchRoute } from '../trigger-identity.js';
import { getPathParamValue } from './request-helpers.js';

interface TriggerStoreContainerApi {
  getContainer: (id: string) => Container | undefined;
}

interface ParsedTriggerReference {
  id: string;
  threshold: string;
}

interface TriggerComponent {
  id?: string;
  agent?: string;
  type: string;
  name: string;
  configuration: {
    threshold?: string;
    auto?: boolean | ActionPolicyAutoMode;
  };
  resolvedState?: 'blocked' | 'manual' | 'auto';
}

interface TriggerRuntimeComponent extends TriggerComponent {
  trigger: (container: Container) => Promise<unknown>;
}

const UPDATE_TRIGGER_TYPES = new Set(['docker', 'dockercompose', 'portainer']);

interface TriggerStaticApi {
  parseIncludeOrIncludeTriggerString: (value: string) => ParsedTriggerReference;
  doesReferenceMatchId: (triggerReference: string, triggerId: string) => boolean;
}

interface TriggerHandlerDependencies {
  storeContainer: TriggerStoreContainerApi;
  mapComponentsToList: (components: Record<string, TriggerRuntimeComponent>) => ApiComponent[];
  getTriggers: () => Record<string, TriggerRuntimeComponent>;
  Trigger: TriggerStaticApi;
  sanitizeLogParam: (value: unknown, maxLength?: number) => string;
  getErrorMessage: (error: unknown) => string;
  log: {
    info: (message: string) => void;
    warn: (message: string) => void;
  };
}

function parseTriggerList(
  triggerString: string | undefined,
  Trigger: TriggerStaticApi,
): ParsedTriggerReference[] | undefined {
  if (!triggerString) {
    return undefined;
  }
  return triggerString
    .split(',')
    .map((entry) => entry.trim())
    .map((entry) => Trigger.parseIncludeOrIncludeTriggerString(entry));
}

function resolveTriggerAssociation(
  trigger: TriggerComponent,
  includedTriggers: ParsedTriggerReference[] | undefined,
  excludedTriggers: ParsedTriggerReference[] | undefined,
  Trigger: TriggerStaticApi,
): TriggerComponent | undefined {
  const triggerId = `${trigger.type}.${trigger.name}`;
  const triggerToAssociate = { ...trigger };

  if (includedTriggers) {
    const includedTrigger = includedTriggers.find((tr) =>
      Trigger.doesReferenceMatchId(tr.id, triggerId),
    );
    if (!includedTrigger) {
      return undefined;
    }
    triggerToAssociate.configuration.threshold = includedTrigger.threshold;
  }

  if (
    excludedTriggers?.some((excludedTrigger) =>
      Trigger.doesReferenceMatchId(excludedTrigger.id, triggerId),
    )
  ) {
    return undefined;
  }

  return triggerToAssociate;
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}

/**
 * Why a trigger does not apply to the requested container (DR-78), each backed by one of
 * the same predicates `getContainerTriggers` already uses to decide association:
 * - `agentOwnership` — `getTriggerAssociationFailureReason` reports this first: the trigger
 *   belongs to a different agent than the container (or the container is remote and the
 *   trigger has none).
 * - `structuralIncompatibility` — only reported once agent ownership checks out; a
 *   dockercompose/portainer trigger whose compose project/service or file doesn't match.
 * - `labelScope` — the container's `dd.action.include`/`dd.action.exclude` (or the
 *   `dd.notification.*` equivalents) labels exclude this trigger, or omit it from a
 *   configured include list.
 */
type TriggerAssociationReason = 'agentOwnership' | 'structuralIncompatibility' | 'labelScope';

interface UnassociatedContainerTrigger {
  id: string;
  type: string;
  name: string;
  agent?: string;
  reason: TriggerAssociationReason;
}

function toUnassociatedTrigger(
  trigger: TriggerComponent,
  reason: TriggerAssociationReason,
): UnassociatedContainerTrigger {
  return {
    id: trigger.id || `${trigger.type}.${trigger.name}`,
    type: trigger.type,
    name: trigger.name,
    agent: trigger.agent,
    reason,
  };
}

/**
 * Attach the action-policy resolver's `resolvedState` to a docker/dockercompose/portainer
 * (update-action) trigger entry in the `GET /containers/:id/triggers` response
 * (spec-6.0.1-action-policy.md API surface). Notification and command triggers
 * are left untouched — `resolvedState` has no meaning outside the update-action
 * candidate set `action-policy.ts` resolves over (`CANDIDATE_TRIGGER_TYPES`).
 *
 * Reads `auto` off the live runtime trigger's configuration (falling back to
 * the already-associated, possibly redacted copy) so the resolver always sees
 * the real configured auto mode rather than a masked/redacted value.
 */
function attachResolvedState(
  trigger: TriggerComponent,
  triggerMap: Record<string, TriggerRuntimeComponent>,
  container: Container,
): TriggerComponent {
  if (!UPDATE_TRIGGER_TYPES.has(trigger.type.toLowerCase())) {
    return trigger;
  }
  const triggerId = trigger.id || `${trigger.type}.${trigger.name}`;
  const runtimeTrigger = triggerMap[triggerId];
  const policyTrigger: ActionPolicyTrigger = {
    type: trigger.type,
    configuration: (runtimeTrigger ?? trigger).configuration,
    getId: () => triggerId,
  };
  const { state } = resolveForTrigger(policyTrigger, container);
  return { ...trigger, resolvedState: state };
}

function createGetContainerTriggersHandler({
  storeContainer,
  mapComponentsToList,
  getTriggers,
  Trigger,
}: Pick<
  TriggerHandlerDependencies,
  'storeContainer' | 'mapComponentsToList' | 'getTriggers' | 'Trigger'
>) {
  return async function getContainerTriggers(req: Request, res: Response) {
    const id = getPathParamValue(req.params.id);
    const container = storeContainer.getContainer(id);
    if (!container) {
      sendErrorResponse(res, 404, 'Container not found');
      return;
    }

    const triggerMap = getTriggers();
    const allTriggers = mapComponentsToList(triggerMap);
    // Parsed per category (#494) — a trigger only ever consults the include/exclude
    // list scoped to its own category, never the deprecated triggerInclude/triggerExclude mirror.
    const actionIncludedTriggers = parseTriggerList(container.actionTriggerInclude, Trigger);
    const actionExcludedTriggers = parseTriggerList(container.actionTriggerExclude, Trigger);
    const notificationIncludedTriggers = parseTriggerList(
      container.notificationTriggerInclude,
      Trigger,
    );
    const notificationExcludedTriggers = parseTriggerList(
      container.notificationTriggerExclude,
      Trigger,
    );

    // Triggers dropped for DR-78's reason reporting (agent/structural mismatch, or label-scope
    // exclusion) — additive alongside the existing `data`/`total` envelope, never in place of it.
    const unassociatedTriggers: UnassociatedContainerTrigger[] = [];

    const associatedTriggers = allTriggers
      .filter((trigger) => {
        const triggerId = trigger.id || `${trigger.type}.${trigger.name}`;
        const runtimeTrigger = triggerMap[triggerId];
        const candidate = (runtimeTrigger || trigger) as unknown as TriggerComponent;
        const reason = getTriggerAssociationFailureReason(candidate, container);
        if (!reason) {
          return true;
        }
        unassociatedTriggers.push(toUnassociatedTrigger(trigger, reason));
        return false;
      })
      .map((trigger) => {
        const [includedTriggers, excludedTriggers] =
          getTriggerCategoryForType(trigger.type) === 'action'
            ? [actionIncludedTriggers, actionExcludedTriggers]
            : [notificationIncludedTriggers, notificationExcludedTriggers];
        const associated = resolveTriggerAssociation(
          trigger,
          includedTriggers,
          excludedTriggers,
          Trigger,
        );
        if (!associated) {
          unassociatedTriggers.push(toUnassociatedTrigger(trigger, 'labelScope'));
          return undefined;
        }
        return attachResolvedState(associated, triggerMap, container);
      })
      .filter(isDefined);

    res.status(200).json({
      data: associatedTriggers,
      total: associatedTriggers.length,
      unassociatedTriggers,
      notificationSkips: getNotificationSkipsForContainer(container.id),
    });
  };
}

function buildTriggerId(triggerAgent: string, triggerType: string, triggerName: string): string {
  return triggerAgent
    ? `${triggerAgent}.${triggerType}.${triggerName}`
    : `${triggerType}.${triggerName}`;
}

function getRemoteContainerTriggerError(
  containerToTrigger: Container,
  triggerAgent: string,
  triggerType: string,
): string | undefined {
  if (!containerToTrigger.agent || triggerAgent) {
    return undefined;
  }
  if (triggerType !== 'docker' && triggerType !== 'dockercompose' && triggerType !== 'portainer') {
    return undefined;
  }
  return `Cannot execute local ${triggerType} trigger on remote container ${containerToTrigger.agent}.${containerToTrigger.id}`;
}

function createRunTriggerHandler({
  storeContainer,
  getTriggers,
  sanitizeLogParam,
  getErrorMessage,
  log,
}: Pick<
  TriggerHandlerDependencies,
  'storeContainer' | 'getTriggers' | 'sanitizeLogParam' | 'getErrorMessage' | 'log'
>) {
  /**
   * Run trigger.
   * @param {*} req
   * @param {*} res
   */
  return async function runTrigger(req: Request, res: Response) {
    const id = getPathParamValue(req.params.id);
    const triggerAgent = getPathParamValue(req.params.triggerAgent);
    const triggerType = getPathParamValue(req.params.triggerType);
    const triggerName = getPathParamValue(req.params.triggerName);

    // The one route whose required scope depends on a path parameter, so the
    // check runs here rather than as static route middleware: running a
    // docker/dockercompose trigger against a container updates it, while
    // running a notification trigger only sends a message. The CI rebuild
    // providers (githubdispatch, gitlabpipeline) start a CI run under
    // Drydock's credential, so requiresActionScope holds them to
    // containers:update as well.
    //
    // It runs before the container lookup on purpose. Checking afterwards
    // would answer 404 for an unknown id and 403 for a known one, handing a
    // key that holds neither scope a container-existence oracle.
    const requiredScope = requiresActionScope(triggerType) ? 'containers:update' : 'triggers:test';
    if (!enforceApiKeyScope(req, res, requiredScope)) {
      return;
    }

    const containerToTrigger = storeContainer.getContainer(id);
    if (!containerToTrigger) {
      sendErrorResponse(res, 404, 'Container not found');
      return;
    }

    const remoteContainerTriggerError = getRemoteContainerTriggerError(
      containerToTrigger,
      triggerAgent,
      triggerType,
    );
    if (remoteContainerTriggerError) {
      sendErrorResponse(res, 400, remoteContainerTriggerError);
      return;
    }

    const triggerId = buildTriggerId(triggerAgent, triggerType, triggerName);
    const resolvedTrigger = getTriggers()[triggerId];
    // A dotted type or name can fold an agent into the path and land on an
    // agent-owned component the early scope check filed under notification.
    const triggerToRun =
      resolvedTrigger &&
      doesTriggerMatchRoute(resolvedTrigger, {
        type: triggerType,
        name: triggerName,
        agent: triggerAgent,
      })
        ? resolvedTrigger
        : undefined;
    if (!triggerToRun) {
      sendErrorResponse(res, 404, 'Trigger not found');
      return;
    }

    // Scope and dispatch follow the component that was actually resolved.
    const isActionTrigger = getTriggerCategoryForType(triggerToRun.type) === 'action';
    if (
      !enforceApiKeyScope(
        req,
        res,
        requiresActionScope(triggerToRun.type) ? 'containers:update' : 'triggers:test',
      )
    ) {
      return;
    }
    if (isActionTrigger && !areContainerActionsEnabled()) {
      sendErrorResponse(res, 403, CONTAINER_ACTIONS_DISABLED_MESSAGE);
      return;
    }

    if (Trigger.isRollbackContainer(containerToTrigger)) {
      sendErrorResponse(res, 409, 'Cannot update temporary rollback container');
      return;
    }

    try {
      if (UPDATE_TRIGGER_TYPES.has(triggerToRun.type.toLowerCase())) {
        const accepted = await requestContainerUpdate(containerToTrigger, {
          trigger: triggerToRun as { type: string; trigger: TriggerRuntimeComponent['trigger'] },
        });
        log.info(
          `Accepted update trigger (type=${sanitizeLogParam(triggerType)}, name=${sanitizeLogParam(triggerName)}, container=${sanitizeLogParam(JSON.stringify(containerToTrigger), 500)})`,
        );
        res.status(202).json({ operationId: accepted.operationId });
        return;
      }

      await triggerToRun.trigger(containerToTrigger);
      clearNotificationSkip(triggerId, containerToTrigger.id);
      log.info(
        `Trigger executed with success (type=${sanitizeLogParam(triggerType)}, name=${sanitizeLogParam(triggerName)}, container=${sanitizeLogParam(JSON.stringify(containerToTrigger), 500)})`,
      );
      res.status(200).json({});
    } catch (error: unknown) {
      if (error instanceof UpdateRequestError) {
        sendErrorResponse(res, error.statusCode, error.message);
        return;
      }

      const errorMessage = getErrorMessage(error);
      const sanitizedReason = errorMessage ? sanitizePreviewErrorReason(errorMessage) : '';
      log.warn(
        `Error when running trigger (type=${sanitizeLogParam(triggerType)}, name=${sanitizeLogParam(triggerName)}) (${sanitizeLogParam(sanitizedReason)})`,
      );
      sendErrorResponse(
        res,
        500,
        sanitizedReason || `Error when running trigger (type=${triggerType}, name=${triggerName})`,
      );
    }
  };
}

export function createTriggerHandlers(dependencies: TriggerHandlerDependencies) {
  const getContainerTriggers = createGetContainerTriggersHandler(dependencies);
  const runTrigger = createRunTriggerHandler(dependencies);
  return {
    getContainerTriggers,
    runTrigger,
  };
}
