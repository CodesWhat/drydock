import type { NextFunction, Request, Response } from 'express';
import { recordAuthzDenial } from './authz-denial.js';
import { sendErrorResponse } from './error-response.js';
import type { PrincipalCarrier } from './principal.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'TRACE']);

/** The scope label a refused same-origin check carries in the audit row and the denial metric. */
const CSRF_DENIAL_SCOPE = 'csrf';
const CSRF_FAILED_MESSAGE = 'CSRF validation failed';
const CSRF_REVERSE_PROXY_MESSAGE =
  'CSRF validation failed. If Drydock is behind a reverse proxy that terminates TLS, ' +
  'set DD_SERVER_TRUSTPROXY=1 and restart — without it Drydock sees the request as ' +
  'http:// while your browser uses https://. ' +
  'See https://getdrydock.com/docs/faq#csrf-validation-failed-403-behind-a-reverse-proxy';

function parseOrigin(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    // Stryker disable next-line ConditionalExpression,MethodExpression,StringLiteral: a blank value makes new URL throw, and the catch below returns the same undefined
    value.trim() === ''
  ) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  return parsed.origin;
}

function getFirstForwardedValue(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const firstValue = value
    .split(',')
    .map((candidate) => candidate.trim())
    .find((candidate) => candidate.length > 0);
  return firstValue || undefined;
}

function parseProtocol(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const normalizedValue = value.trim().toLowerCase().replace(/:$/, '');
  if (normalizedValue !== 'http' && normalizedValue !== 'https') {
    return undefined;
  }

  return normalizedValue;
}

function getExpectedOrigin(req: Request): string | undefined {
  // req.protocol is already trust-proxy-gated by Express: it reads X-Forwarded-Proto
  // only when "trust proxy" is enabled, so we do not need to read that header directly.
  const protocol = parseProtocol(req.protocol);
  if (!protocol) {
    return undefined;
  }

  // Only honour X-Forwarded-Host when Express trust proxy is enabled; otherwise a
  // client could forge the header to make the expected origin match an attacker origin.
  const trustProxyEnabled = Boolean(req.app?.get('trust proxy'));
  const host =
    (trustProxyEnabled ? getFirstForwardedValue(req.get('x-forwarded-host')) : undefined) ??
    req.get('host');
  if (
    typeof host !== 'string' ||
    // Stryker disable next-line ConditionalExpression,MethodExpression,StringLiteral: a blank host makes the origin URL invalid, so parseOrigin returns undefined just the same
    host.trim() === ''
  ) {
    return undefined;
  }

  return parseOrigin(`${protocol}://${host}`);
}

function getRequestOrigin(req: Request): string | undefined {
  const origin = parseOrigin(req.get('origin'));
  if (origin) {
    return origin;
  }

  return parseOrigin(req.get('referer'));
}

function isUnsafeMethod(method: unknown): boolean {
  // Stryker disable next-line StringLiteral: an empty method and any other non-safe string are both unsafe
  return !SAFE_METHODS.has(String(method || '').toUpperCase());
}

function isSessionCookieRequest(req: Request): boolean {
  const cookieHeader = req.get('cookie');
  return typeof cookieHeader === 'string' && cookieHeader.trim() !== '';
}

// Presence is judged on the raw headers, never on whether they parse, so an empty,
// malformed or `null` Origin cannot masquerade as a header-free CLI request.
function hasBrowserOriginMetadata(req: Request): boolean {
  return ['origin', 'referer', 'sec-fetch-site'].some((name) => req.get(name) !== undefined);
}

function isCrossSiteFetch(req: Request): boolean {
  const secFetchSite = req.get('sec-fetch-site');
  return typeof secFetchSite === 'string' && secFetchSite.trim().toLowerCase() === 'cross-site';
}

/**
 * Detect the classic reverse-proxy misconfiguration behind a same-origin CSRF
 * rejection: a TLS-terminating proxy forwards `X-Forwarded-Proto: https` while
 * Drydock sees a plain-http connection (`DD_SERVER_TRUSTPROXY` unset), so the
 * expected origin is computed as `http://…` and never matches the browser's
 * `https://…` origin. Used only to make the 403 message actionable.
 */
function isLikelyReverseProxyMismatch(req: Request): boolean {
  if (req.protocol !== 'http') {
    return false;
  }
  return getFirstForwardedValue(req.get('x-forwarded-proto'))?.toLowerCase() === 'https';
}

/**
 * Enforce same-origin checks for browser-originated state-changing requests.
 *
 * Cookie-authenticated requests always need a matching origin. Cookie-free
 * requests (anonymous-auth installs, where the browser sends no session
 * cookie) get the same check whenever they carry Origin, Referer or
 * Sec-Fetch-Site, so a hostile page cannot fire body-less POSTs at the API.
 * Only requests with none of those headers (CLI and integration clients) pass.
 */
export function requireSameOriginForMutations(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!isUnsafeMethod(req.method)) {
    next();
    return;
  }

  if (!isSessionCookieRequest(req) && !hasBrowserOriginMetadata(req)) {
    next();
    return;
  }

  if (isCrossSiteFetch(req)) {
    recordAuthzDenial(req as PrincipalCarrier, { scope: CSRF_DENIAL_SCOPE });
    sendErrorResponse(res, 403, CSRF_FAILED_MESSAGE);
    return;
  }

  const expectedOrigin = getExpectedOrigin(req);
  const requestOrigin = getRequestOrigin(req);

  // Stryker disable next-line LogicalOperator: the third operand on csrf.ts:163 (requestOrigin !== expectedOrigin) already rejects whenever exactly one origin is missing (undefined !== string), and `!expectedOrigin && !requestOrigin` still rejects when both are missing
  if (!expectedOrigin || !requestOrigin || requestOrigin !== expectedOrigin) {
    recordAuthzDenial(req as PrincipalCarrier, { scope: CSRF_DENIAL_SCOPE });
    sendErrorResponse(
      res,
      403,
      isLikelyReverseProxyMismatch(req) ? CSRF_REVERSE_PROXY_MESSAGE : CSRF_FAILED_MESSAGE,
    );
    return;
  }

  next();
}
