import type { Response } from 'express';
import type { Logger } from 'pino';
import {
  AGENT_REQUEST_TIMEOUT_MESSAGE,
  AGENT_RESPONSE_TIMEOUT_MESSAGE,
  isAgentRequestTimeoutError,
  isAgentResponseTimeoutError,
} from '../agent/AgentRequestTimeoutError.js';
import logger from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import type { AuditEntry } from '../model/audit.js';
import type { Container } from '../model/container.js';
import { getErrorMessage } from '../util/error.js';
import { recordAuditEvent } from './audit-events.js';
import { sendErrorResponse } from './error-response.js';

const log = logger.child({ component: 'api-helpers' });

const INVALID_REQUEST_PARAMETERS_MESSAGE = 'Invalid request parameters';
const INTERNAL_SERVER_ERROR_MESSAGE = 'Internal server error';
const CONTAINER_ACTION_ERROR_MESSAGE = 'Unable to complete container action';

interface JoiValidationErrorLike {
  isJoi?: unknown;
  details?: { message?: unknown }[];
}

function isJoiValidationError(error: unknown): error is JoiValidationErrorLike {
  return Boolean(
    error &&
      typeof error === 'object' &&
      (error as JoiValidationErrorLike).isJoi === true &&
      Array.isArray((error as JoiValidationErrorLike).details),
  );
}

function getJoiValidationDetails(error: JoiValidationErrorLike): string {
  return error.details
    .map((detail) => (typeof detail?.message === 'string' ? detail.message.trim() : ''))
    .filter((message) => message !== '')
    .join(', ');
}

export function sanitizeApiError(error: unknown): string {
  if (isJoiValidationError(error)) {
    const detailMessage = getJoiValidationDetails(error);
    const fallbackMessage = getErrorMessage(error);
    const message = detailMessage || fallbackMessage;
    log.warn(`API validation error (${sanitizeLogParam(message, 500)})`);
    return INVALID_REQUEST_PARAMETERS_MESSAGE;
  }

  const message = getErrorMessage(error);
  log.error(`Unhandled API error (${sanitizeLogParam(message, 500)})`);
  return INTERNAL_SERVER_ERROR_MESSAGE;
}

/**
 * Handle a container action error by logging, recording an audit event, and sending a 500 response (504 for an agent request timeout).
 */
export function handleContainerActionError({
  error,
  action,
  actionLabel,
  id,
  container,
  log,
  res,
}: {
  error: unknown;
  action: AuditEntry['action'];
  actionLabel: string;
  id: string;
  container: Container;
  log: Logger;
  res: Response;
}): string {
  const message = getErrorMessage(error);
  log.warn(`Error ${actionLabel} container ${sanitizeLogParam(id)} (${sanitizeLogParam(message)})`);

  recordAuditEvent({
    action,
    container,
    status: 'error',
    details: message,
  });

  if (isAgentRequestTimeoutError(error)) {
    // The agent ran out of time on the Docker call. The operation may still
    // finish on the host, so say that instead of a generic failure.
    sendErrorResponse(res, 504, {
      message: AGENT_REQUEST_TIMEOUT_MESSAGE,
      details: { reason: 'request-timeout' },
    });
  } else if (isAgentResponseTimeoutError(error)) {
    // The controller heard nothing back (a restarting agent, a dropped link),
    // so the action may or may not have run. Same 504 family, distinct reason.
    sendErrorResponse(res, 504, {
      message: AGENT_RESPONSE_TIMEOUT_MESSAGE,
      details: { reason: 'response-timeout' },
    });
  } else {
    sendErrorResponse(res, 500, CONTAINER_ACTION_ERROR_MESSAGE);
  }

  return message;
}
