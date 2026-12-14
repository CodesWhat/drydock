/**
 * Failure rows for state-changing requests.
 *
 * Most handlers that can fail already say so: a failed update, rollback or
 * container action writes its own `status: error` row, and a refused scope
 * writes `auth-denied`. A handler that throws on the way to a 500 without
 * writing one leaves nothing, so the audit log shows the attempt succeeded or
 * never happened. This middleware closes that gap. When a POST, PUT, PATCH or
 * DELETE ends in a 5xx and nothing recorded an error row while it was served, it
 * writes a `request-failed` row naming the actor and the route.
 *
 * 4xx answers are not failures of the action (bad input, not found, a conflict)
 * and a refusal for role or scope is audited as a denial, so they are left alone.
 * Repeats of the same failure by the same actor are throttled to one row a
 * minute per route pattern (not per concrete URL) so a broken route hit in a loop
 * can't fill the table.
 */
import type { NextFunction, Request, Response } from 'express';
import logger from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import {
  type AuditRequestScope,
  runOutsideAuditActor,
  runWithAuditRequestScope,
} from '../store/audit-actor.js';
import {
  getAuditActorForRequest,
  getAuditActorIdentityIdForRequest,
  getAuditRoleForRequest,
} from './audit-actor.js';
import { recordAuditEvent } from './audit-events.js';
import { shouldAuditWithinWindow, trackThrottleRoute } from './audit-throttle.js';

const log = logger.child({ component: 'request-failure-audit' });

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const MAX_TARGET_LENGTH = 200;

function targetOf(req: Request): string {
  const path = (req.originalUrl ?? '').split('?')[0].slice(0, MAX_TARGET_LENGTH);
  return `${req.method} ${sanitizeLogParam(path)}`;
}

function recordFailedRequest(req: Request, statusCode: number, routeKey: string): void {
  const actor = getAuditActorForRequest(req);
  const target = targetOf(req);
  if (!shouldAuditWithinWindow(`failed\u0000${actor ?? ''}\u0000${routeKey}`)) {
    return;
  }
  const role = getAuditRoleForRequest(req);
  const actorIdentityId = getAuditActorIdentityIdForRequest(req);
  try {
    // The response is finishing outside the request's async context, so the
    // actor is named explicitly and nothing is inherited from whatever context
    // the event fires in.
    runOutsideAuditActor(() =>
      recordAuditEvent({
        action: 'request-failed',
        status: 'error',
        containerName: 'api',
        details: `${target}; status=${statusCode}`,
        ...(actor !== undefined ? { actor } : {}),
        ...(role !== undefined ? { actorRole: role } : {}),
        ...(actorIdentityId !== undefined ? { actorIdentityId } : {}),
      }),
    );
  } catch (error) {
    // Bookkeeping must never take a request down with it.
    log.warn(`Unable to audit a failed request (${(error as Error).message})`);
  }
}

/** Mount after authentication and `bindAuditActor`. */
export function auditFailedMutations(req: Request, res: Response, next: NextFunction): void {
  if (!MUTATING_METHODS.has(req.method)) {
    next();
    return;
  }
  const scope: AuditRequestScope = { errorRows: 0 };
  const routeKey = trackThrottleRoute(req);
  let settled = false;
  const settle = () => {
    if (settled) {
      return;
    }
    settled = true;
    if (res.statusCode >= 500 && scope.errorRows === 0) {
      recordFailedRequest(req, res.statusCode, routeKey());
    }
  };
  res.once('finish', settle);
  // `close` fires after `finish` on a normal response. It fires on its own when
  // the client or a proxy hangs up first, and Node never emits `finish` for a
  // response ended after that. A 5xx already set is settled at once. Otherwise
  // the handler is still running, so settle when it ends the response, by which
  // point a thrown error has been turned into its 500.
  res.once('close', () => {
    if (settled) {
      return;
    }
    if (res.statusCode >= 500 || typeof res.end !== 'function') {
      settle();
      return;
    }
    const end = res.end;
    res.end = function patchedEnd(this: Response, ...args: unknown[]) {
      try {
        return (end as (...a: unknown[]) => Response).apply(this, args);
      } finally {
        settle();
      }
    } as typeof res.end;
  });
  runWithAuditRequestScope(scope, next);
}
