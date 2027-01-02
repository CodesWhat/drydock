import { STATUS_CODES } from 'node:http';
import type { Response } from 'express';
import type { RateLimitExceededEventHandler } from 'express-rate-limit';
import { type ApiErrorCode, defaultErrorCodeForStatus } from './error-codes.js';

type ErrorDetails = Record<string, unknown>;

type SendErrorResponseOptions = {
  code?: ApiErrorCode;
  details?: ErrorDetails;
  message?: string;
};

function normalizeSendErrorResponseOptions(
  messageOrOptions?: SendErrorResponseOptions | string | undefined,
): SendErrorResponseOptions {
  if (typeof messageOrOptions === 'string') {
    return { message: messageOrOptions };
  }
  return messageOrOptions ?? {};
}

export function sendErrorResponse(
  res: Response,
  statusCode: number,
  messageOrOptions?: SendErrorResponseOptions | string | undefined,
): void {
  const { code, details, message } = normalizeSendErrorResponseOptions(messageOrOptions);
  const resolvedMessage = message ?? STATUS_CODES[statusCode] ?? 'Error';
  res.status(statusCode).json({
    error: resolvedMessage,
    code: code ?? defaultErrorCodeForStatus(statusCode),
    ...(details ? { details } : {}),
  });
}

export const sendRateLimitResponse: RateLimitExceededEventHandler = (_req, res, _next, options) => {
  sendErrorResponse(res, options.statusCode, options.message);
};
