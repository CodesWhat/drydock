/**
 * Default deny for API keys that carry agent, watcher or group restrictions.
 *
 * Mounted once on the API router, after authentication. It applies only to a
 * key principal that has restrictions; sessions, Basic, OIDC, anonymous access
 * and unrestricted keys are waved through untouched. For a restricted key every
 * request is refused with 403 (counted and audited through `recordAuthzDenial`,
 * like any other authorization denial) unless it matches a route in
 * {@link ROUTES}, which are the routes known to apply the restrictions:
 *
 *   - `list`: GET /containers. The handler filters to in-scope containers
 *     before it sorts, pages and counts, so `total` never leaks fleet size.
 *   - `container`: every container-by-id read and action (detail, delete,
 *     stats, release notes, update operations, triggers, effective policy,
 *     update policy, watch, vulnerabilities, SBOM, scan, logs, start, stop,
 *     restart and update). The guard itself looks the container up and answers
 *     404 `Container not found` when it is missing or outside the key's
 *     restrictions, so the two are one response and existence does not leak.
 *     No container handler needs to know about restrictions, and a new handler
 *     under these paths cannot forget to check.
 *   - `bulk`: POST /containers/update. The handler rejects each out-of-scope id
 *     in the per-id `rejected` list as `Container not found`, the same entry a
 *     nonexistent id gets, and updates the rest.
 *   - `mint`: POST /api-keys. The handler enforces that a restricted key can
 *     only mint a key at least as restricted as itself.
 *
 * Everything else stays denied for a restricted key. That covers the container
 * routers' other routes (summary, recent-status, security overview, scan-all,
 * bulk watch, backups, groups, dependencies, label overrides, preview,
 * update-chain-preview, env reveal), the SSE event streams, the agent,
 * watcher, registry, trigger, notification, approval, cleanup, image, stats,
 * group-policy and update-operation routes, settings, preferences, audit,
 * backup, store, log, debug and config, and key listing and revocation.
 * A route becomes available to a restricted key only by being added here with a
 * handler that applies the restrictions.
 *
 * Matching is deliberately no looser than Express's own: case-insensitive, one
 * optional trailing slash, one non-empty segment per `:id`. A path Express
 * would route somewhere else is not matched here, and falls through to the deny.
 */

import type { NextFunction, Request, Response } from 'express';
import type { Container } from '../model/container.js';
import type { ApiKeyRestrictions } from '../store/api-key.js';
import * as storeContainer from '../store/container.js';
import { containerInRestriction, getKeyRestrictions } from './api-key-restrictions.js';
import { recordAuthzDenial } from './authz-denial.js';
import { sendErrorResponse } from './error-response.js';
import type { PrincipalCarrier } from './principal.js';

export const RESTRICTED_KEY_DENIAL_SCOPE = 'api-key-restriction';
export const RESTRICTED_KEY_DENIED_MESSAGE =
  'This API key is restricted to specific agents, watchers or groups and cannot use this route';
const CONTAINER_NOT_FOUND_MESSAGE = 'Container not found';

type RouteKind = 'list' | 'container' | 'bulk' | 'mint';

interface AwareRoute {
  method: string;
  kind: RouteKind;
  pattern: RegExp;
}

const ID = '([^/]+)';

function route(method: string, kind: RouteKind, path: string): AwareRoute {
  return { method, kind, pattern: new RegExp(`^${path}/?$`, 'i') };
}

function containerRoute(method: string, suffix = ''): AwareRoute {
  return route(method, 'container', `/containers/${ID}${suffix}`);
}

/**
 * Container paths whose first segment is a literal, not an id. Express matches
 * those literal routes before `/:id`, so a by-id pattern must not claim them:
 * `/containers/security/vulnerabilities` is the fleet-wide overview, not a
 * container called `security`.
 */
const RESERVED_CONTAINER_SEGMENTS = new Set([
  'backups',
  'dependencies',
  'groups',
  'recent-status',
  'scan-all',
  'security',
  'stats',
  'summary',
  'update',
  'watch',
]);

const ROUTES: readonly AwareRoute[] = [
  route('GET', 'list', '/containers'),
  route('POST', 'bulk', '/containers/update'),
  route('POST', 'mint', '/api-keys'),
  containerRoute('GET'),
  containerRoute('DELETE'),
  containerRoute('GET', '/stats'),
  containerRoute('GET', '/stats/stream'),
  containerRoute('GET', '/intermediate-release-notes'),
  containerRoute('GET', '/release-notes'),
  containerRoute('GET', '/update-operations'),
  containerRoute('GET', '/triggers'),
  containerRoute('GET', '/effective-policy'),
  containerRoute('POST', '/triggers/[^/]+/[^/]+'),
  containerRoute('POST', '/triggers/[^/]+/[^/]+/[^/]+'),
  containerRoute('PATCH', '/update-policy'),
  containerRoute('POST', '/watch'),
  containerRoute('GET', '/vulnerabilities'),
  containerRoute('GET', '/sbom'),
  containerRoute('POST', '/scan'),
  containerRoute('GET', '/logs'),
  containerRoute('POST', '/start'),
  containerRoute('POST', '/stop'),
  containerRoute('POST', '/restart'),
  containerRoute('POST', '/update'),
];

/** Decode an id the way Express decodes a path parameter, or undefined when it cannot. */
function decodeId(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

function deny(req: Request, res: Response): void {
  recordAuthzDenial(req as PrincipalCarrier, { scope: RESTRICTED_KEY_DENIAL_SCOPE });
  sendErrorResponse(res, 403, RESTRICTED_KEY_DENIED_MESSAGE);
}

// List, detail and actions can all return runtime details. An unresolved name or
// short ID is not enough to establish that a scoped key can see the owner.
function scopeNetworkParents(res: Response, restrictions: ApiKeyRestrictions): void {
  const send = res.json.bind(res);
  function project(container: Container) {
    const runtime = container.details;
    if (!runtime?.networkParent) return container;
    const owner = storeContainer.getContainer(runtime.networkParent);
    if (
      owner &&
      owner.agent === container.agent &&
      owner.watcher === container.watcher &&
      containerInRestriction(owner, restrictions)
    ) {
      return container;
    }
    const { networkParent: _parent, ...details } = runtime;
    return { ...container, details };
  }
  res.json = (body) => {
    if (Array.isArray(body?.data)) return send({ ...body, data: body.data.map(project) });
    if (body?.details) return send(project(body));
    // Start, stop and restart wrap the container in `result`.
    return send(body?.result?.details ? { ...body, result: project(body.result) } : body);
  };
}

export function restrictedKeyGuard(req: Request, res: Response, next: NextFunction): void {
  const restrictions = getKeyRestrictions(req as PrincipalCarrier);
  if (restrictions === undefined) {
    next();
    return;
  }

  for (const candidate of ROUTES) {
    if (candidate.method !== req.method) {
      continue;
    }
    const match = candidate.pattern.exec(req.path);
    if (!match) {
      continue;
    }
    if (candidate.kind === 'list') scopeNetworkParents(res, restrictions);
    if (candidate.kind !== 'container') {
      next();
      return;
    }
    const rawId = match[1];
    if (RESERVED_CONTAINER_SEGMENTS.has(rawId.toLowerCase())) {
      continue;
    }
    const id = decodeId(rawId);
    const container = id === undefined ? undefined : storeContainer.getContainer(id);
    if (!container || !containerInRestriction(container, restrictions)) {
      sendErrorResponse(res, 404, CONTAINER_NOT_FOUND_MESSAGE);
      return;
    }
    scopeNetworkParents(res, restrictions);
    next();
    return;
  }

  deny(req, res);
}
