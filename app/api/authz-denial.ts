/**
 * What a refused request leaves behind: a metric bump every time and, at most
 * once a minute per actor and route, an `auth-denied` audit row.
 *
 * The throttle exists so a viewer probing every admin route, or a script
 * retrying a forbidden call in a loop, can't fill the audit table. The counter
 * takes every refusal, so the throttle never hides the volume.
 */

import logger from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import { recordAuthzDenied } from '../prometheus/auth.js';
import { getAuditActorForRequest, getAuditActorIdentityIdForRequest } from './audit-actor.js';
import { recordAuditEvent } from './audit-events.js';
import {
  _resetAuditThrottleForTests,
  shouldAuditWithinWindow,
  throttleRouteOf,
} from './audit-throttle.js';
import type { PrincipalCarrier } from './principal.js';
import { resolvePrincipalRole } from './principal-role.js';

const log = logger.child({ component: 'authz-denial' });

/** Role label for a request authenticated with an API key, which has scopes and no role. */
export const API_KEY_ROLE_LABEL = 'api-key';

interface RequestLike extends PrincipalCarrier {
  method?: string;
  baseUrl?: string;
  originalUrl?: string;
  route?: { path?: unknown };
}

export interface AuthzDenial {
  /** The scope the route declared, or `session-only`. */
  scope: string;
  /** The role floor that was missed, when the refusal was about a role. */
  requiredRole?: string;
}

/**
 * The route a request was matched to, as `METHOD /mount/:param`. A refusal that
 * happens before routing (the same-origin check) has no matched route yet, so it
 * falls back to the request path with the query string dropped.
 */
function routeOf(req: RequestLike): string {
  const method = req.method ?? 'UNKNOWN';
  if (typeof req.route?.path === 'string') {
    return `${method} ${req.baseUrl ?? ''}${req.route.path === '/' ? '' : req.route.path}`;
  }
  const path = (req.originalUrl ?? req.baseUrl ?? '').split('?')[0];
  return `${method} ${path}`;
}

/**
 * Count a refused request and, unless the same actor was already refused on the
 * same route within the last minute, write an audit row for it.
 * @param req - the refused request
 * @param denial - what it was refused
 * @param now - clock override for tests
 */
export function recordAuthzDenial(
  req: PrincipalCarrier,
  denial: AuthzDenial,
  now: number = Date.now(),
): void {
  const principal = req.principal;
  const role = principal ? resolvePrincipalRole(principal) : undefined;
  recordAuthzDenied(denial.scope, role ?? API_KEY_ROLE_LABEL);

  const actor = getAuditActorForRequest(req);
  const actorIdentityId = getAuditActorIdentityIdForRequest(req);
  const route = routeOf(req as RequestLike);
  if (
    !shouldAuditWithinWindow(
      `denied\u0000${actor ?? ''}\u0000${throttleRouteOf(req as RequestLike)}`,
      now,
    )
  ) {
    return;
  }
  const roleDetail = role ?? API_KEY_ROLE_LABEL;
  const required = denial.requiredRole === undefined ? '' : `; requiredRole=${denial.requiredRole}`;
  try {
    recordAuditEvent({
      action: 'auth-denied',
      status: 'error',
      containerName: 'authorization',
      details: `${sanitizeLogParam(route)}; scope=${denial.scope}; role=${roleDetail}${required}`,
      ...(actor !== undefined ? { actor } : {}),
      ...(role !== undefined ? { actorRole: role } : {}),
      ...(actorIdentityId !== undefined ? { actorIdentityId } : {}),
    });
  } catch (error) {
    // Bookkeeping must never turn a 403 into a 500.
    log.warn(`Unable to audit an authorization denial (${(error as Error).message})`);
  }
}

export function _resetAuthzDenialStateForTests(): void {
  _resetAuditThrottleForTests();
}
