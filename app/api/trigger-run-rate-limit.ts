import type { RequestHandler } from 'express';
import type { Options } from 'express-rate-limit';
import { getServerConfiguration } from '../configuration/index.js';
import { sendRateLimitResponse } from './error-response.js';
import {
  createAuthenticatedRouteRateLimitKeyGenerator,
  isIdentityAwareRateLimitKeyingEnabled,
} from './rate-limit-key.js';

/**
 * The params of the trigger run routes. The limiter never reads them; casting
 * it to this handler type lets it sit in front of the typed run handlers.
 */
export type TriggerRunLimiter = RequestHandler<{ type: string; name: string; agent: string }>;

export const TRIGGER_RUN_RATE_LIMIT_WINDOW_MS = 60_000;
export const TRIGGER_RUN_RATE_LIMIT_MAX = 60;

/**
 * Options for the limiter on manual trigger runs. A run can start a container
 * update or send a notification, so each caller gets its own per-minute cap on
 * top of the outer API budget.
 */
export function getTriggerRunRateLimitOptions(): Partial<Options> {
  const serverConfiguration = getServerConfiguration() as Record<string, unknown>;
  const keyGenerator = createAuthenticatedRouteRateLimitKeyGenerator(
    isIdentityAwareRateLimitKeyingEnabled(serverConfiguration),
  );
  return {
    windowMs: TRIGGER_RUN_RATE_LIMIT_WINDOW_MS,
    max: TRIGGER_RUN_RATE_LIMIT_MAX,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false },
    handler: sendRateLimitResponse,
    message: `Trigger run rate limit exceeded. Max ${TRIGGER_RUN_RATE_LIMIT_MAX} per minute.`,
    ...(keyGenerator ? { keyGenerator } : {}),
  };
}
