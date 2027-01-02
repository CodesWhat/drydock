import type { Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import joi from 'joi';
import { toAgentOperationSummary } from '../agent/api/operation.js';
import * as agent from '../agent/index.js';
import logger from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import { type Container, isFileSourcedContainer } from '../model/container.js';
import * as registry from '../registry/index.js';
import * as storeContainer from '../store/container.js';
import { getOperationById } from '../store/update-operation.js';
import { clearNotificationSkip } from '../triggers/notification-skips.js';
import { parseDispatchedDigest } from '../triggers/providers/docker/dispatched-digest.js';
import { parseMaturityAdmission } from '../triggers/providers/docker/maturity-admission.js';
import Trigger from '../triggers/providers/Trigger.js';
import {
  getTriggerCategoryForType,
  isStoreBoundTriggerType,
  requiresActionScope,
} from '../triggers/trigger-category.js';
import { requestContainerUpdate, UpdateRequestError } from '../updates/request-update.js';
import { getErrorStatusCode } from '../util/error.js';
import * as component from './component.js';
import {
  areContainerActionsEnabled,
  CONTAINER_ACTIONS_DISABLED_MESSAGE,
} from './container-update-dispatch.js';
import { sendErrorResponse } from './error-response.js';
import { sanitizePreviewErrorReason } from './preview-errors.js';
import { DYNAMIC_SCOPE, enforceAccess, scoped } from './route-scopes.js';
import { doesTriggerMatchRoute } from './trigger-identity.js';
import { getTriggerRunRateLimitOptions, type TriggerRunLimiter } from './trigger-run-rate-limit.js';
import { registerTriggerSkipRoutes } from './trigger-skips.js';

const log = logger.child({ component: 'trigger' });

interface RunTriggerParams {
  type: string;
  name: string;
}

interface RunRemoteTriggerParams extends RunTriggerParams {
  agent: string;
}

interface TriggerUpdateKind {
  kind: string;
  localValue?: unknown;
  remoteValue?: unknown;
  semverDiff?: string;
}

interface TriggerRequestBody extends Record<string, unknown> {
  id: string;
  agent?: string;
  updateKind?: TriggerUpdateKind;
  operationId?: string;
}

interface ErrorResponsePayload {
  error?: unknown;
  details?: unknown;
}

const triggerRequestBodySchema = joi
  .object<TriggerRequestBody>({
    id: joi.string().trim().min(1).required(),
    agent: joi.string().trim().min(1),
    operationId: joi.string().trim().min(1),
  })
  .unknown(true);

const SIMULATED_TEXT_MAX_LENGTH = 2048;
const simulatedText = () => joi.string().max(SIMULATED_TEXT_MAX_LENGTH);

/**
 * The container a notification test-fire may describe. A notification trigger
 * run from this route renders a message about a container that need not
 * exist, so the body is the container, but only the fields a message template
 * reads survive. `labels`, the label-derived trigger filters and every other
 * unknown key are stripped, nested ones included, and strings are bounded.
 */
const notificationSimulationSchema = joi
  .object({
    id: joi.string().trim().min(1).max(256).required(),
    agent: joi.string().trim().min(1),
    operationId: joi.string().trim().min(1),
    name: simulatedText(),
    displayName: simulatedText(),
    displayIcon: simulatedText(),
    status: simulatedText(),
    watcher: simulatedText(),
    updateAvailable: joi.boolean(),
    image: joi.object({
      id: simulatedText(),
      registry: joi.object({
        name: simulatedText(),
        url: simulatedText(),
        lookupImage: simulatedText(),
        lookupUrl: simulatedText(),
      }),
      name: simulatedText(),
      tag: joi.object({
        value: simulatedText(),
        semver: joi.boolean(),
        tagPrecision: joi.string().valid('specific', 'floating'),
      }),
      digest: joi.object({
        watch: joi.boolean(),
        value: simulatedText(),
        repo: simulatedText(),
      }),
      architecture: simulatedText(),
      os: simulatedText(),
      variant: simulatedText(),
      created: simulatedText(),
      softwareVersion: simulatedText(),
    }),
    result: joi.object({
      tag: simulatedText(),
      suggestedTag: simulatedText(),
      digest: simulatedText(),
      created: simulatedText(),
      softwareVersion: simulatedText(),
      publishedAt: simulatedText(),
      link: simulatedText(),
    }),
    updateKind: joi.object({
      kind: simulatedText(),
      localValue: simulatedText(),
      remoteValue: simulatedText(),
      semverDiff: simulatedText(),
    }),
    error: joi.object({ message: simulatedText() }),
  })
  .options({ stripUnknown: true });

const INVALID_TRIGGER_REQUEST_BODY_ERROR = 'Invalid trigger request body';
const UPDATE_TRIGGER_TYPES = new Set(['docker', 'dockercompose', 'portainer']);

/**
 * The scope these two routes are reachable at depends on the trigger named in
 * the path, so it cannot be static route middleware.
 *
 * An action provider does something to the host: docker, dockercompose and
 * portainer dispatch a real container update through `requestContainerUpdate`,
 * and command executes a configured host command. Firing one is not a test, so
 * it takes `containers:update`. A notification provider only sends a message,
 * which is what `triggers:test` is for. githubdispatch and gitlabpipeline are
 * notification providers for label scoping but start a CI run under Drydock's
 * credential, so they take `containers:update` too (`requiresActionScope`).
 *
 * Resolved through `requiresActionScope`, the same helper
 * `api/container/triggers.ts` uses, so one trigger type cannot end
 * up needing different scopes on two routes. Note this is a wider set than
 * `UPDATE_TRIGGER_TYPES` below, deliberately: command never reaches
 * `requestContainerUpdate`, but running an operator-configured shell command is
 * not a test-fire either.
 */
function requiredScopeForTriggerType(triggerType: string) {
  return requiresActionScope(triggerType) ? 'containers:update' : 'triggers:test';
}

function validateTriggerRequestBody(body: unknown): {
  value?: TriggerRequestBody;
  error?: string;
} {
  const validationResult = triggerRequestBodySchema.validate(body, {
    abortEarly: false,
    convert: false,
  });

  if (validationResult.error) {
    return {
      error: validationResult.error.message,
    };
  }

  return {
    value: validationResult.value,
  };
}

/**
 * Reduce a notification test-fire body to the bounded simulation shape.
 */
function sanitizeNotificationSimulation(body: TriggerRequestBody): {
  value?: Container;
  error?: string;
} {
  const validationResult = notificationSimulationSchema.validate(body, {
    abortEarly: false,
    convert: false,
  });
  if (validationResult.error) {
    return { error: validationResult.error.message };
  }
  return { value: validationResult.value as unknown as Container };
}

function getRemoteErrorPayload(error: unknown): ErrorResponsePayload | undefined {
  if (!error || typeof error !== 'object') {
    return undefined;
  }
  const response = (error as { response?: unknown }).response;
  if (!response || typeof response !== 'object') {
    return undefined;
  }
  const data = (response as { data?: unknown }).data;
  return data && typeof data === 'object' ? (data as ErrorResponsePayload) : undefined;
}

function getRemoteErrorMessage(error: unknown): string | undefined {
  const payload = getRemoteErrorPayload(error);
  return typeof payload?.error === 'string' ? payload.error : undefined;
}

function getRemoteErrorDetails(error: unknown): Record<string, unknown> | undefined {
  const payload = getRemoteErrorPayload(error);
  return payload?.details && typeof payload.details === 'object'
    ? (payload.details as Record<string, unknown>)
    : undefined;
}

function buildAgentQualifiedTriggerId(
  agentName: string,
  triggerType: string,
  triggerName: string,
): string {
  return `${agentName}.${triggerType}.${triggerName}`;
}

function formatStoredContainerOwner(container: Container): string {
  /* v8 ignore next -- route ownership errors normally involve agent-owned containers. */
  return container.agent ? `${container.agent}.${container.id}` : container.id;
}

function refuseRemoteContainer(
  res: Response,
  triggerType: string,
  triggerName: string,
  agentName: string,
  containerId: string,
) {
  log.warn(
    `Cannot execute local trigger ${sanitizeLogParam(triggerType)}.${sanitizeLogParam(triggerName)} on remote container ${sanitizeLogParam(agentName)}.${sanitizeLogParam(containerId)}`,
  );
  sendErrorResponse(
    res,
    400,
    `Cannot execute local trigger ${triggerType}.${triggerName} on remote container ${agentName}.${containerId}`,
  );
}

function getRouteAgentOwnershipError(agentName: string, container: Container): string | undefined {
  if (container.agent === agentName) {
    return undefined;
  }
  return `Route agent ${agentName} does not own container ${formatStoredContainerOwner(container)}`;
}

interface RunTriggerOptions {
  /**
   * The agent route is called by the controller with the real container a
   * notification is about, transient fields included, so its notification
   * payloads run as sent. Store-bound triggers are re-read on every route.
   */
  trustNotificationPayload: boolean;
}

/**
 * Run a specific trigger. Store-bound triggers (actions and CI dispatch) run
 * on the container stored under the body's id; notification triggers run on
 * a simulated container built from the body.
 */
export async function runTrigger(req: Request<RunTriggerParams>, res: Response) {
  return runLocalTrigger(req, res, { trustNotificationPayload: false });
}

/**
 * Agent-side entry point for a trigger the controller asked this agent to run.
 */
export async function runTriggerFromController(req: Request<RunTriggerParams>, res: Response) {
  return runLocalTrigger(req, res, { trustNotificationPayload: true });
}

async function runLocalTrigger(
  req: Request<RunTriggerParams>,
  res: Response,
  options: RunTriggerOptions,
) {
  const triggerType = req.params.type;
  const triggerName = req.params.name;

  // Ahead of body validation and every lookup below it, so a key that holds
  // neither scope cannot read a container id or a trigger name out of the
  // status code it gets back.
  if (!enforceAccess(req, res, requiredScopeForTriggerType(triggerType))) {
    return;
  }

  const validationResult = validateTriggerRequestBody(req.body);
  if (validationResult.error || !validationResult.value) {
    log.warn(
      `Invalid trigger request body (type=${sanitizeLogParam(triggerType)}, name=${sanitizeLogParam(triggerName)}, error=${sanitizeLogParam(validationResult.error)})`,
    );
    sendErrorResponse(res, 400, INVALID_TRIGGER_REQUEST_BODY_ERROR);
    return;
  }
  const requestBody = validationResult.value;

  // Running local triggers on remote containers is not supported
  if (requestBody.agent) {
    refuseRemoteContainer(res, triggerType, triggerName, requestBody.agent, requestBody.id);
    return;
  }

  if (
    options.trustNotificationPayload &&
    requestBody.operationId &&
    (triggerType === 'docker' || triggerType === 'dockercompose')
  ) {
    const operation = getOperationById(requestBody.operationId);
    if (operation) {
      if (operation.containerId !== requestBody.id) {
        sendErrorResponse(res, 409, 'Update operation id already exists');
        return;
      }
      res.status(202).json(toAgentOperationSummary(operation));
      return;
    }
  }

  const resolvedTrigger = registry.getState().trigger[`${triggerType}.${triggerName}`];
  // The local route only reaches local components, and only the one its path
  // names. An agent-qualified key such as `edge1.docker.update` is reachable
  // through type=`edge1.docker`, which the scope check files under notification.
  const triggerToRun =
    resolvedTrigger &&
    doesTriggerMatchRoute(resolvedTrigger, { type: triggerType, name: triggerName, agent: '' })
      ? resolvedTrigger
      : undefined;
  if (!triggerToRun) {
    log.warn(
      `No trigger found(type=${sanitizeLogParam(triggerType)}, name=${sanitizeLogParam(triggerName)})`,
    );
    sendErrorResponse(
      res,
      404,
      `Error when running trigger ${triggerType}.${triggerName} (trigger not found)`,
    );
    return;
  }

  // Scope and dispatch follow the component that was actually resolved.
  const resolvedCategoryIsAction = getTriggerCategoryForType(triggerToRun.type) === 'action';
  if (!enforceAccess(req, res, requiredScopeForTriggerType(triggerToRun.type))) {
    return;
  }
  if (resolvedCategoryIsAction && !areContainerActionsEnabled()) {
    sendErrorResponse(res, 403, CONTAINER_ACTIONS_DISABLED_MESSAGE);
    return;
  }

  // A synthetic container from a file watcher has nothing running to act on. Update triggers
  // are refused further down by the eligibility blockers; this covers the other actions.
  if (isFileSourcedContainer(requestBody) && resolvedCategoryIsAction) {
    sendErrorResponse(res, 409, 'Containers from a file watcher are notification-only');
    return;
  }

  let containerToTrigger: Container;
  if (isStoreBoundTriggerType(triggerToRun.type)) {
    // The body only names the container. Image, labels and result come from
    // the store, so a forged body cannot steer what the trigger acts on.
    const storedContainer = storeContainer.getContainer(requestBody.id);
    if (!storedContainer) {
      sendErrorResponse(res, 404, 'Container not found');
      return;
    }
    if (storedContainer.agent) {
      refuseRemoteContainer(
        res,
        triggerType,
        triggerName,
        storedContainer.agent,
        storedContainer.id,
      );
      return;
    }
    containerToTrigger = storedContainer;
  } else {
    const simulation = options.trustNotificationPayload
      ? { value: requestBody as unknown as Container }
      : sanitizeNotificationSimulation(requestBody);
    if (simulation.error || !simulation.value) {
      log.warn(
        `Invalid notification simulation body (type=${sanitizeLogParam(triggerType)}, name=${sanitizeLogParam(triggerName)}, error=${sanitizeLogParam(simulation.error)})`,
      );
      sendErrorResponse(res, 400, INVALID_TRIGGER_REQUEST_BODY_ERROR);
      return;
    }
    containerToTrigger = simulation.value;
    // Ensure updateKind exists for template rendering (test containers
    // from the API don't have the computed getter that validate() adds)
    if (!containerToTrigger.updateKind) {
      containerToTrigger.updateKind = {
        kind: 'unknown',
        localValue: undefined,
        remoteValue: undefined,
        semverDiff: 'unknown',
      };
    }
  }

  if (Trigger.isRollbackContainer(containerToTrigger)) {
    sendErrorResponse(res, 409, 'Cannot update temporary rollback container');
    return;
  }

  try {
    if (UPDATE_TRIGGER_TYPES.has(triggerToRun.type.toLowerCase())) {
      const operationId = requestBody.operationId;
      // Only the agent route puts an admission on the response; a request body never does.
      const maturityAdmission = parseMaturityAdmission(res.locals?.maturityAdmission);
      const dispatchedDigest = parseDispatchedDigest(res.locals?.dispatchedDigest);
      const accepted = await requestContainerUpdate(
        maturityAdmission || dispatchedDigest
          ? {
              ...containerToTrigger,
              ...(maturityAdmission ? { maturityAdmission } : {}),
              ...(dispatchedDigest ? { dispatchedDigest } : {}),
            }
          : containerToTrigger,
        {
          trigger: triggerToRun as { type: string; trigger: typeof triggerToRun.trigger },
          ...(operationId !== undefined ? { operationId } : {}),
        },
      );
      log.info(
        `Accepted update trigger ${sanitizeLogParam(triggerType)}.${sanitizeLogParam(triggerName)} (container=${sanitizeLogParam(containerToTrigger.id)})`,
      );
      res.status(202).json({ operationId: accepted.operationId });
      return;
    }

    log.debug(
      `Running trigger ${sanitizeLogParam(triggerType)}.${sanitizeLogParam(triggerName)} (container=${sanitizeLogParam(JSON.stringify(containerToTrigger), 500)})`,
    );
    await triggerToRun.trigger(containerToTrigger);
    clearNotificationSkip(`${triggerType}.${triggerName}`, containerToTrigger.id);
    log.info(
      `Trigger executed with success (type=${sanitizeLogParam(triggerType)}, name=${sanitizeLogParam(triggerName)}, container=${sanitizeLogParam(JSON.stringify(containerToTrigger), 500)})`,
    );
    res.status(200).json({});
  } catch (e) {
    if (e instanceof UpdateRequestError) {
      sendErrorResponse(res, e.statusCode, e.message);
      return;
    }

    const sanitizedReason = sanitizePreviewErrorReason(e);
    log.warn(
      `Error when running trigger ${sanitizeLogParam(triggerType)}.${sanitizeLogParam(triggerName)} (${sanitizeLogParam(sanitizedReason)})`,
    );
    sendErrorResponse(res, 500, {
      message: `Error when running trigger ${triggerType}.${triggerName}`,
      details: sanitizedReason ? { reason: sanitizedReason } : undefined,
    });
  }
}

/**
 * Run a specifically targeted remote trigger.
 */
export async function runRemoteTrigger(req: Request<RunRemoteTriggerParams>, res: Response) {
  const { agent: agentName, type: triggerType, name: triggerName } = req.params;

  // Before the agent lookup, for the same reason: a 404 here would otherwise
  // tell an unauthorized caller which agents are enrolled.
  if (!enforceAccess(req, res, requiredScopeForTriggerType(triggerType))) {
    return;
  }

  if (getTriggerCategoryForType(triggerType) === 'action' && !areContainerActionsEnabled()) {
    sendErrorResponse(res, 403, CONTAINER_ACTIONS_DISABLED_MESSAGE);
    return;
  }

  const agentClient = agent.getAgent(agentName);
  if (!agentClient) {
    sendErrorResponse(res, 404, `Agent ${agentName} not found`);
    return;
  }

  const validationResult = validateTriggerRequestBody(req.body);
  if (validationResult.error || !validationResult.value) {
    log.warn(
      `Invalid remote trigger request body (agent=${sanitizeLogParam(agentName)}, type=${sanitizeLogParam(triggerType)}, name=${sanitizeLogParam(triggerName)}, error=${sanitizeLogParam(validationResult.error)})`,
    );
    sendErrorResponse(res, 400, INVALID_TRIGGER_REQUEST_BODY_ERROR);
    return;
  }
  const requestBody = validationResult.value;

  let containerToTrigger: Container;
  if (isStoreBoundTriggerType(triggerType)) {
    // Forward the controller's stored copy, never the caller's description of
    // it; the agent re-reads its own store again on arrival.
    const storedContainer = storeContainer.getContainer(requestBody.id);
    if (!storedContainer) {
      sendErrorResponse(res, 404, 'Container not found');
      return;
    }
    const ownershipError = getRouteAgentOwnershipError(agentName, storedContainer);
    if (ownershipError) {
      sendErrorResponse(res, 409, ownershipError);
      return;
    }
    containerToTrigger = storedContainer;
  } else {
    const simulation = sanitizeNotificationSimulation(requestBody);
    if (simulation.error || !simulation.value) {
      log.warn(
        `Invalid remote notification simulation body (agent=${sanitizeLogParam(agentName)}, type=${sanitizeLogParam(triggerType)}, name=${sanitizeLogParam(triggerName)}, error=${sanitizeLogParam(simulation.error)})`,
      );
      sendErrorResponse(res, 400, INVALID_TRIGGER_REQUEST_BODY_ERROR);
      return;
    }
    containerToTrigger = simulation.value;
  }

  if (Trigger.isRollbackContainer(containerToTrigger)) {
    sendErrorResponse(res, 409, 'Cannot update temporary rollback container');
    return;
  }

  const callerOperationId = requestBody.operationId;

  try {
    if (UPDATE_TRIGGER_TYPES.has(triggerType.toLowerCase())) {
      const storedContainer = containerToTrigger;
      const triggerId = buildAgentQualifiedTriggerId(agentName, triggerType, triggerName);
      const resolvedTrigger = registry.getState().trigger[triggerId];
      const triggerToRun =
        resolvedTrigger &&
        doesTriggerMatchRoute(resolvedTrigger, {
          type: triggerType,
          name: triggerName,
          agent: agentName,
        })
          ? resolvedTrigger
          : undefined;
      if (!triggerToRun) {
        sendErrorResponse(res, 404, `Remote update trigger ${triggerId} not found`);
        return;
      }

      const accepted = await requestContainerUpdate(storedContainer, {
        trigger: triggerToRun as { type: string; trigger: typeof triggerToRun.trigger },
        ...(callerOperationId !== undefined ? { operationId: callerOperationId } : {}),
      });
      log.info(
        `Accepted remote update trigger ${sanitizeLogParam(triggerId)} (container=${sanitizeLogParam(storedContainer.id)}, operationId=${sanitizeLogParam(accepted.operationId)})`,
      );
      res.status(202).json({ operationId: accepted.operationId });
      return;
    }

    const runtimeContext =
      callerOperationId !== undefined ? { operationId: callerOperationId } : undefined;
    await agentClient.runRemoteTrigger(
      containerToTrigger,
      triggerType,
      triggerName,
      runtimeContext,
    );
    log.info(
      `Remote trigger executed with success (agent=${sanitizeLogParam(agentName)}, type=${sanitizeLogParam(triggerType)}, name=${sanitizeLogParam(triggerName)}, container=${sanitizeLogParam(containerToTrigger.id)})`,
    );
    res.status(200).json({});
  } catch (e) {
    if (e instanceof UpdateRequestError) {
      sendErrorResponse(res, e.statusCode, e.message);
      return;
    }

    const sanitizedReason = sanitizePreviewErrorReason(e);
    log.warn(
      `Error when running remote trigger ${sanitizeLogParam(triggerType)}.${sanitizeLogParam(triggerName)} on agent ${sanitizeLogParam(agentName)} (${sanitizeLogParam(sanitizedReason)})`,
    );
    const remoteStatusCode = getErrorStatusCode(e, true);
    const remoteErrorMessage = getRemoteErrorMessage(e);
    const remoteErrorDetails = getRemoteErrorDetails(e);
    if (remoteStatusCode && remoteErrorMessage) {
      sendErrorResponse(res, remoteStatusCode, {
        message: remoteErrorMessage,
        details: remoteErrorDetails,
      });
      return;
    }
    sendErrorResponse(res, 500, {
      message: `Error when running remote trigger ${triggerType}.${triggerName} on agent ${agentName}`,
      details: sanitizedReason ? { reason: sanitizedReason } : undefined,
    });
  }
}

/**
 * Init Router.
 * @returns {*}
 */
export function init() {
  const router = component.init('trigger', undefined, registerTriggerSkipRoutes);
  const runLimiter = rateLimit(getTriggerRunRateLimitOptions()) as TriggerRunLimiter;
  router.post('/:type/:name', runLimiter, scoped(DYNAMIC_SCOPE, runTrigger));
  router.post('/:type/:name/:agent', runLimiter, scoped(DYNAMIC_SCOPE, runRemoteTrigger));
  return router;
}
