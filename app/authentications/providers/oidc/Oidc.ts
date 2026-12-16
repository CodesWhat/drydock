import { readFile } from 'node:fs/promises';
import type { ConnectionOptions } from 'node:tls';
import type { Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { createRemoteJWKSet, type JWTVerifyGetKey, customFetch as joseCustomFetch } from 'jose';
import * as openidClientLibrary from 'openid-client';
import { Agent, fetch as undiciFetch } from 'undici';
import { v4 as uuid } from 'uuid';
import { recordAuditEvent } from '../../../api/audit-events.js';
import type { AuthRequest } from '../../../api/auth-types.js';
import type { Authenticator } from '../../../api/authenticator-chain.js';
import { sendErrorResponse } from '../../../api/error-response.js';
import type { AuthenticatedPrincipal } from '../../../api/principal.js';
import type { Role } from '../../../api/roles.js';
import { writeSessionPrincipal } from '../../../api/session-principal.js';
import { ddEnvVars, getPublicUrl, getServerConfiguration } from '../../../configuration/index.js';
import { sanitizeLogParam } from '../../../log/sanitize.js';
import { observeAuthLoginDuration, recordAuthLogin } from '../../../prometheus/auth.js';
import { resolveConfiguredPath } from '../../../runtime/paths.js';
import { linkOidcIdentity } from '../../../store/oidc-identity.js';
import { getErrorChainMessage } from '../../../util/error.js';
import {
  destroyOidcSessionsForIdpLogout,
  enforceConcurrentSessionLimit,
  type SessionStoreLike,
} from '../../../util/session-limit.js';
import { sleep } from '../../../util/sleep.js';
import Authentication from '../Authentication.js';
import { enforceOidcAccessPolicy, OidcAccessDeniedError } from './access-policy.js';
import {
  BACKCHANNEL_LOGOUT_RATE_LIMIT,
  ExpiringKeySet,
  LOGOUT_MARKER_TTL_MS,
  LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS,
  LogoutTokenCapacityError,
  type LogoutTokenContext,
  LogoutTokenError,
  readLogoutTokenParameter,
  registerBackchannelLogoutRoute,
  sendInvalidRequest,
  verifyLogoutToken,
} from './backchannel-logout.js';
import { type BearerBindingContext, verifyBearerBinding } from './bearer-binding.js';
import {
  highestConfiguredOidcRole,
  isOidcGroupClaimMissing,
  isOidcRoleMappingConfigured,
  OIDC_DEFAULT_ROLE_VALUES,
  resolveOidcRole,
  usesOidcGroupClaim,
} from './role-mapping.js';
import { DEFAULT_OIDC_SCOPE, parseOidcScope, splitOidcScope } from './scope.js';

const OIDC_CHECKS_TTL_MS = 5 * 60 * 1000;
const OIDC_MAX_PENDING_CHECKS = 5;
const OIDC_SESSION_LOCK_WAIT_TIMEOUT_MS = 10 * 1000;
const OIDC_SESSION_LOCK_STALE_TTL_MS = 60 * 1000;
const DEFAULT_MAX_CONCURRENT_SESSIONS_PER_USER = 5;
const oidcSessionLocks = new Map<string, Promise<void>>();
const OIDC_STATE_PATTERN = /^[A-Za-z0-9._~-]{8,256}$/;
const SENSITIVE_OIDC_PARAMS = new Set([
  'access_token',
  'client_id',
  'client_secret',
  'code_challenge',
  'code_verifier',
  'state',
  'nonce',
  'code',
  'refresh_token',
  'id_token',
]);
// Every SENSITIVE_OIDC_PARAMS name is [a-z_], so none needs regex escaping.
const SENSITIVE_OIDC_MESSAGE_PARAM_NAMES = Array.from(SENSITIVE_OIDC_PARAMS).join('|');
const SENSITIVE_OIDC_ASSIGNMENT_PATTERN = new RegExp(
  `((?:"|')?(?:${SENSITIVE_OIDC_MESSAGE_PARAM_NAMES})(?:"|')?\\s*[:=]\\s*)(?:"[^"]*"|'[^']*'|[^\\s,)&\\]}]+)`,
  'gi',
);
const OIDC_URL_IN_TEXT_PATTERN = /https?:\/\/[^\s<>"')\]]+/gi;
const OIDC_BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
// RFC-1918 private IPv4 ranges with optional :port
const OIDC_PRIVATE_IP_PATTERN =
  /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})(?::\d{1,5})?\b/g;
// Absolute Unix filesystem paths: /seg1/seg2... (at least two segments).
// Require preceding whitespace or start-of-string to avoid matching URL path
// segments that remain after URL redaction.
const OIDC_ABS_PATH_PATTERN = /(?<=^|\s)\/[^\s/]+(?:\/[^\s/]*)+/g;

interface OidcAppLike {
  use: (path: string, middleware: unknown) => void;
  get: (path: string, handler: (req: Request, res: Response) => void) => void;
  post: (path: string, handler: (req: Request, res: Response) => void) => void;
}

interface OidcPendingCheck {
  state: string;
  codeVerifier: string;
  createdAt: number;
}

type OidcPendingChecks = Record<string, OidcPendingCheck>;

interface OidcSessionEntry {
  pending?: Record<string, unknown>;
  state?: unknown;
  codeVerifier?: unknown;
}

interface OidcSessionLike {
  oidc?: Record<string, OidcSessionEntry>;
  rememberMe?: boolean;
  cookie?: {
    maxAge?: number | null;
    expires?: boolean | Date;
  };
  reload?: (callback: (error?: unknown) => void) => void;
  regenerate?: (callback: (error?: unknown) => void) => void;
  save?: (callback: (error?: unknown) => void) => void;
}

interface OidcAuthenticatedUser {
  username: string;
  /** The linked (issuer, subject) identity; absent when the subject could not be linked. */
  identityId?: string;
  /** Set only when group-to-role mapping is configured. */
  role?: Role;
  /**
   * What a browser login records on its session for back-channel logout: the
   * provider's `sid` and `sub` from the ID token, and the issuer and client the
   * login was verified against.
   */
  idpSid?: string;
  idpSub?: string;
  idpIss?: string;
  idpClientId?: string;
}

type OidcVerifyDone = (error: unknown, user?: OidcAuthenticatedUser | false) => void;

type OidcRedirectRequest = Request & {
  session?: OidcSessionLike;
  sessionID?: string;
};

type OidcCallbackRequest = Request & {
  session?: OidcSessionLike;
  sessionID?: string;
  sessionStore?: {
    all?: (callback: (error: unknown, sessions?: unknown) => void) => void;
    destroy?: (sid: string, callback: (error?: unknown) => void) => void;
  };
  originalUrl?: string;
  url: string;
  principal?: AuthenticatedPrincipal;
};

interface OidcCallbackValidationResult {
  callbackUrl: URL;
  callbackState: string;
  pendingChecks: OidcPendingChecks;
  oidcCheck: OidcPendingCheck;
}

interface OidcConfiguration {
  discovery: string;
  clientid: string;
  clientsecret: string;
  cafile?: string;
  insecure: boolean;
  redirect: boolean;
  logouturl?: string;
  timeout: number;
  bearer: boolean;
  beareraudiences?: string;
  allowedemails?: string;
  allowedemaildomains?: string;
  allowunverifiedemail?: boolean;
  requireemailverified?: boolean;
  requiredgroup?: string;
  groupclaim?: string;
  admingroup?: string;
  operatorgroup?: string;
  viewergroup?: string;
  defaultrole?: Role | 'none';
  idtokensignedalg?: string;
  scope?: string;
}

const ID_TOKEN_SIGNED_ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
  'HS256',
  'HS384',
  'HS512',
] as const;

const BEARER_DISABLED_WARNING_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_ID_TOKEN_SIGNED_ALG = 'RS256';
// A provider id longer than this is not stored: it rides in every session row.
const MAX_IDP_SESSION_VALUE_LENGTH = 512;

function readIdpSessionValue(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_IDP_SESSION_VALUE_LENGTH
    ? value
    : undefined;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isValidStateToken(value: unknown): value is string {
  return isNonEmptyString(value) && OIDC_STATE_PATTERN.test(value);
}

function redactUrlParams(url: string): string {
  try {
    const parsed = new URL(url);
    let result = url;
    for (const [key, value] of parsed.searchParams) {
      if (SENSITIVE_OIDC_PARAMS.has(key) && value) {
        result = result.replace(`${key}=${encodeURIComponent(value)}`, `${key}=[REDACTED]`);
      }
    }
    return result;
  } catch {
    return '[unparseable URL]';
  }
}

function sanitizeOidcErrorMessage(error: unknown): string {
  const rawMessage = getErrorChainMessage(error);
  const urlRedactedMessage = rawMessage.replace(OIDC_URL_IN_TEXT_PATTERN, (match) =>
    redactUrlParams(match),
  );
  const tokenRedactedMessage = urlRedactedMessage
    .replace(SENSITIVE_OIDC_ASSIGNMENT_PATTERN, '$1[REDACTED]')
    .replace(OIDC_BEARER_TOKEN_PATTERN, 'Bearer [REDACTED]');
  const ipRedactedMessage = tokenRedactedMessage.replace(
    OIDC_PRIVATE_IP_PATTERN,
    '[internal-addr]',
  );
  const pathRedactedMessage = ipRedactedMessage.replace(OIDC_ABS_PATH_PATTERN, '[path]');
  return sanitizeLogParam(pathRedactedMessage);
}

function parseHttpUrl(value: unknown): URL | undefined {
  if (!isNonEmptyString(value)) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return undefined;
  }
  return parsed;
}

function normalizePathname(pathname: string): string {
  const normalized = pathname.replace(/\/+$/, '');
  return normalized.length > 0 ? normalized : '/';
}

function toEndpointKey(url: URL): string {
  return `${url.origin}${normalizePathname(url.pathname)}`;
}

function getElapsedSeconds(startedAt: bigint): number {
  return Number(process.hrtime.bigint() - startedAt) / 1_000_000_000;
}

function createPendingChecksRecord(): OidcPendingChecks {
  return Object.create(null) as OidcPendingChecks;
}

function isValidCheckEntry(state: unknown, check: unknown): check is OidcPendingCheck {
  return (
    isValidStateToken(state) &&
    !!check &&
    typeof check === 'object' &&
    isNonEmptyString((check as OidcPendingCheck).codeVerifier)
  );
}

function collectValidChecks(pending: Record<string, unknown>, now: number): OidcPendingChecks {
  const result = createPendingChecksRecord();
  Object.entries(pending).forEach(([state, check]) => {
    if (!isValidCheckEntry(state, check)) {
      return;
    }
    const normalizedState = isNonEmptyString(check.state) ? check.state : state;
    if (normalizedState !== state) {
      return;
    }
    const createdAt = typeof check.createdAt === 'number' ? check.createdAt : now;
    if (now - createdAt <= OIDC_CHECKS_TTL_MS) {
      result[state] = { state, codeVerifier: check.codeVerifier, createdAt };
    }
  });
  return result;
}

function convertLegacyFormat(rawChecks: OidcSessionEntry, now: number): OidcPendingChecks {
  if (isValidStateToken(rawChecks.state) && isNonEmptyString(rawChecks.codeVerifier)) {
    return {
      [rawChecks.state]: {
        state: rawChecks.state,
        codeVerifier: rawChecks.codeVerifier,
        createdAt: now,
      },
    };
  }
  return createPendingChecksRecord();
}

function limitToMostRecent(pendingChecks: OidcPendingChecks): OidcPendingChecks {
  const mostRecent = Object.entries(pendingChecks)
    .sort(([, c1], [, c2]) => c2.createdAt - c1.createdAt)
    .slice(0, OIDC_MAX_PENDING_CHECKS);
  const limited = createPendingChecksRecord();
  mostRecent.forEach(([state, check]) => {
    limited[state] = check;
  });
  return limited;
}

function normalizePendingChecks(rawChecks: unknown): OidcPendingChecks {
  const now = Date.now();

  if (rawChecks === null || typeof rawChecks !== 'object') {
    return createPendingChecksRecord();
  }

  let pendingChecks = createPendingChecksRecord();
  const pendingFromSession = (rawChecks as OidcSessionEntry).pending;
  if (pendingFromSession !== null && typeof pendingFromSession === 'object') {
    pendingChecks = collectValidChecks(pendingFromSession, now);
  }

  // Backward compatibility with previously persisted single-check shape.
  if (Object.keys(pendingChecks).length === 0) {
    pendingChecks = convertLegacyFormat(rawChecks, now);
  }

  return limitToMostRecent(pendingChecks);
}

async function withOidcSessionLock<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
  const previousLock = oidcSessionLocks.get(sessionId) || Promise.resolve();
  // The Promise executor runs synchronously, so this placeholder is replaced before any use.
  let releaseLock: () => void = () => {};
  const currentLock = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  const nextLock = previousLock.catch(() => undefined).then(() => currentLock);
  oidcSessionLocks.set(sessionId, nextLock);

  const staleLockCleanupTimer = setTimeout(() => {
    if (oidcSessionLocks.get(sessionId) === nextLock) {
      oidcSessionLocks.delete(sessionId);
    }
  }, OIDC_SESSION_LOCK_STALE_TTL_MS);
  staleLockCleanupTimer.unref?.();

  const previousLockWait = new AbortController();

  try {
    await Promise.race([
      previousLock.catch(() => undefined),
      sleep(OIDC_SESSION_LOCK_WAIT_TIMEOUT_MS, previousLockWait.signal).catch(() => undefined),
    ]);
    return await operation();
  } finally {
    previousLockWait.abort();
    clearTimeout(staleLockCleanupTimer);
    releaseLock();
    if (oidcSessionLocks.get(sessionId) === nextLock) {
      oidcSessionLocks.delete(sessionId);
    }
  }
}

async function reloadSessionIfPossible(session: OidcSessionLike | undefined) {
  if (!session || typeof session.reload !== 'function') {
    return;
  }
  try {
    await new Promise((resolve, reject) => {
      session.reload((err) => {
        if (err) {
          reject(err);
        } else {
          resolve(undefined);
        }
      });
    });
  } catch {
    // Corrupt session — regenerate to self-heal (e.g. WUD migration)
    if (typeof session.regenerate === 'function') {
      await new Promise((resolve, reject) => {
        session.regenerate((err) => (err ? reject(err) : resolve(undefined)));
      });
    }
  }
}

async function saveSessionIfPossible(session: OidcSessionLike | undefined) {
  if (!session || typeof session.save !== 'function') {
    return;
  }
  await new Promise((resolve, reject) => {
    session.save((err) => {
      if (err) {
        reject(err);
      } else {
        resolve(undefined);
      }
    });
  });
}

async function regenerateSessionIfPossible(session: OidcSessionLike | undefined) {
  if (!session || typeof session.regenerate !== 'function') {
    return;
  }
  await new Promise((resolve, reject) => {
    session.regenerate((err) => {
      if (err) {
        reject(err);
      } else {
        resolve(undefined);
      }
    });
  });
}

function getMaxConcurrentSessionsPerUser(): number {
  const serverConfiguration = getServerConfiguration() as Record<string, unknown>;
  const configuredMaxSessions = (serverConfiguration.session as Record<string, unknown> | undefined)
    ?.maxconcurrentsessions;

  if (
    typeof configuredMaxSessions !== 'number' ||
    !Number.isInteger(configuredMaxSessions) ||
    configuredMaxSessions < 1
  ) {
    return DEFAULT_MAX_CONCURRENT_SESSIONS_PER_USER;
  }

  return configuredMaxSessions;
}

/**
 * Htpasswd authentication.
 */
class Oidc extends Authentication<OidcConfiguration> {
  openidClient: typeof openidClientLibrary = openidClientLibrary;
  client?: openidClientLibrary.Configuration;
  clientInitializationPromise?: Promise<void>;
  logoutUrl?: string;
  oidcFetch?: openidClientLibrary.CustomFetch;
  bearerJwks?: { uri: string; getKey: JWTVerifyGetKey };
  private lastBearerDisabledWarningAt = Number.NEGATIVE_INFINITY;
  private groupClaimChecked = false;
  /** Logout token ids accepted and still acceptable by anything else, so a replay is refused. */
  readonly logoutTokenReplayCache = new ExpiringKeySet();
  /** Provider sessions an accepted logout named, so a login that was already in flight is refused. */
  readonly logoutMarkers = new ExpiringKeySet();
  backchannelLogoutRateLimit = BACKCHANNEL_LOGOUT_RATE_LIMIT;

  getSessionKey() {
    return this.name || 'default';
  }

  async getOpenIdClient() {
    return this.openidClient;
  }

  /**
   * Get the Trigger configuration schema.
   * @returns {*}
   */
  getConfigurationSchema() {
    return this.joi.object().keys({
      discovery: this.joi
        .string()
        .uri({ scheme: ['https'] })
        .required(),
      clientid: this.joi.string().required(),
      clientsecret: this.joi.string().required(),
      cafile: this.joi.string(),
      insecure: this.joi.boolean().default(false),
      redirect: this.joi.boolean().default(false),
      logouturl: this.joi.string().uri({ scheme: ['http', 'https'] }),
      timeout: this.joi.number().greater(500).default(5000),
      bearer: this.joi.boolean().default(false),
      beareraudiences: this.joi.string().allow(''),
      allowedemails: this.joi.string().allow(''),
      allowedemaildomains: this.joi.string().allow(''),
      allowunverifiedemail: this.joi.boolean(),
      requireemailverified: this.joi.boolean(),
      requiredgroup: this.joi.string().allow(''),
      groupclaim: this.joi.string(),
      admingroup: this.joi.string().allow(''),
      operatorgroup: this.joi.string().allow(''),
      viewergroup: this.joi.string().allow(''),
      // Fails registration on anything else: a typo must not guess a role.
      defaultrole: this.joi
        .string()
        .trim()
        .lowercase()
        .valid(...OIDC_DEFAULT_ROLE_VALUES)
        .messages({
          'any.only': `"defaultrole" must be one of ${OIDC_DEFAULT_ROLE_VALUES.join(', ')}`,
        }),
      idtokensignedalg: this.joi.string().valid(...ID_TOKEN_SIGNED_ALGORITHMS),
      // Left without a joi default so an unset SCOPE stays distinguishable
      // from an explicit one; the default applies where the request is built.
      scope: this.joi
        .string()
        .custom((value: string, helpers) => {
          const parsed = parseOidcScope(value);
          return 'error' in parsed ? helpers.message({ custom: parsed.error }) : parsed.scope;
        })
        .messages({
          'string.empty': `"scope" must list at least one scope, for example "${DEFAULT_OIDC_SCOPE}"`,
        }),
    });
  }

  validateConfiguration(configuration: OidcConfiguration): OidcConfiguration {
    const validatedConfiguration = super.validateConfiguration(configuration);
    if (
      typeof configuration.scope === 'string' &&
      !splitOidcScope(configuration.scope).includes('openid')
    ) {
      this.log.debug('"scope" has no "openid"; adding it to the authorization request');
    }
    const publicUrl = ddEnvVars.DD_PUBLIC_URL;
    if (typeof publicUrl !== 'string' || publicUrl.trim().length === 0) {
      throw new Error('DD_PUBLIC_URL must be set when OIDC authentication is configured');
    }
    return validatedConfiguration;
  }

  /**
   * Sanitize sensitive data
   * @returns {*}
   */
  maskConfiguration(): OidcConfiguration {
    return {
      ...this.configuration,
      discovery: this.configuration.discovery,
      clientid: Oidc.mask(this.configuration.clientid),
      clientsecret: Oidc.mask(this.configuration.clientsecret),
      ...(this.configuration.cafile ? { cafile: Oidc.mask(this.configuration.cafile) } : {}),
      redirect: this.configuration.redirect,
      timeout: this.configuration.timeout,
      bearer: this.configuration.bearer,
    };
  }

  private async discoverClient(): Promise<void> {
    this.log.debug(`Discovering configuration from ${this.configuration.discovery}`);
    const openidClient = await this.getOpenIdClient();
    const timeoutSeconds = Math.ceil(this.configuration.timeout / 1000);
    const discoveryUrl = new URL(this.configuration.discovery);
    const discoveryOptions: openidClientLibrary.DiscoveryRequestOptions = {
      timeout: timeoutSeconds,
    };
    if (this.configuration.cafile || this.configuration.insecure) {
      const connectOptions: ConnectionOptions = {};
      if (this.configuration.cafile) {
        const caFilePath = resolveConfiguredPath(this.configuration.cafile, {
          label: 'OIDC CA certificate path',
        });
        connectOptions.ca = await readFile(caFilePath);
      }
      if (this.configuration.insecure) {
        this.log.warn('TLS certificate verification disabled for OIDC - do not use in production');
        connectOptions.rejectUnauthorized = false;
      }
      const dispatcher = new Agent({
        allowH2: false,
        connect: connectOptions,
      });
      // Use undici's own fetch rather than Node's global fetch. Node 24
      // ships with built-in undici 7 (v1 dispatcher interface), while the
      // app's userland undici@8 Agent has the v2 interface. Passing a v2
      // Agent as `dispatcher` to the global fetch fails silently with
      // "fetch failed" because the handlers don't satisfy the v1 contract
      // (see undici PR #4827 — the Node 22 Dispatcher1Wrapper bridge is
      // not present on Node 24). Pairing undici@8's fetch with undici@8's
      // Agent keeps both halves on the same dispatcher version.
      //
      // Casts go through `unknown` because undici's RequestInfo /
      // RequestInit / Response are nominally distinct from the lib.dom
      // types that openid-client's CustomFetch is typed against. The
      // runtime shapes match (Node 24's global fetch is undici under
      // the hood), so the casts are safe.
      //
      // `Response` is already in scope as Express's response type from
      // the top-of-file import, so the cast target is reached via
      // `ReturnType<openidClientLibrary.CustomFetch>` to avoid colliding
      // with that name.
      type UndiciFetchInput = Parameters<typeof undiciFetch>[0];
      type UndiciFetchInit = Parameters<typeof undiciFetch>[1];
      type CustomFetchResult = ReturnType<openidClientLibrary.CustomFetch>;
      const oidcFetch: openidClientLibrary.CustomFetch = (input, init) =>
        undiciFetch(input as unknown as UndiciFetchInput, {
          ...(init as unknown as UndiciFetchInit),
          dispatcher,
        }) as unknown as CustomFetchResult;
      discoveryOptions[openidClient.customFetch] = oidcFetch;
      this.oidcFetch = oidcFetch;
    }
    this.client = await openidClient.discovery(
      discoveryUrl,
      this.configuration.clientid,
      this.configuration.idtokensignedalg
        ? {
            client_secret: this.configuration.clientsecret,
            id_token_signed_response_alg: this.configuration.idtokensignedalg,
          }
        : this.configuration.clientsecret,
      openidClient.ClientSecretPost(this.configuration.clientsecret),
      discoveryOptions,
    );
    this.logoutUrl = this.configuration.logouturl;
    try {
      this.logoutUrl = openidClient.buildEndSessionUrl(this.client).href;
    } catch (e: unknown) {
      this.log.warn(` End session url is not supported (${sanitizeOidcErrorMessage(e)})`);
    }
  }

  async ensureClientInitialized(): Promise<void> {
    if (this.client) {
      return;
    }

    if (!this.clientInitializationPromise) {
      const initializationAttempt = this.discoverClient()
        .catch((error: unknown) => {
          this.client = undefined;
          throw error;
        })
        .finally(() => {
          if (this.clientInitializationPromise === initializationAttempt) {
            this.clientInitializationPromise = undefined;
          }
        });
      this.clientInitializationPromise = initializationAttempt;
    }

    await this.clientInitializationPromise;
  }

  async initAuthentication() {
    this.logoutUrl = this.configuration.logouturl;
    if (this.configuration.bearer) {
      this.log.info(
        'OIDC bearer authentication is enabled: access tokens issued for this client are accepted as Authorization: Bearer',
      );
    }

    try {
      await this.ensureClientInitialized();
    } catch (e: unknown) {
      this.log.warn(
        `OIDC discovery unavailable during startup (${sanitizeOidcErrorMessage(e)}). Drydock will retry on the next authentication attempt.`,
      );
    }
  }

  getInitializedClient(): openidClientLibrary.Configuration {
    if (!this.client) {
      throw new Error('OIDC client is not initialized');
    }
    return this.client;
  }

  /**
   * Mount the browser-facing redirect and callback routes, plus the limiter
   * that fronts them. Called once, when the provider joins the chain.
   */
  registerAuthenticationRoutes(app?: OidcAppLike): void {
    if (!app) {
      throw new Error('OIDC strategy requires an express app instance');
    }
    const oidcLimiter = rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 50,
      // The identity provider's back-channel calls have a limiter of their own,
      // so browser traffic from the same address can't use up their budget.
      skip: (req: Request) =>
        req.method === 'POST' && req.path.replace(/\/+$/, '') === '/backchannel-logout',
      standardHeaders: true,
      legacyHeaders: false,
      validate: { xForwardedForHeader: false },
    });
    const backchannelLimiter = rateLimit({
      windowMs: 15 * 60 * 1000,
      max: this.backchannelLogoutRateLimit,
      standardHeaders: true,
      legacyHeaders: false,
      validate: { xForwardedForHeader: false },
    });
    app.use(`/auth/oidc/${this.name}`, oidcLimiter);
    app.get(`/auth/oidc/${this.name}/redirect`, (req, res) => {
      void this.redirect(req, res);
    });
    app.get(`/auth/oidc/${this.name}/cb`, (req, res) => {
      void this.callback(req, res);
    });
    // Called by the identity provider, not a browser: no session, no CSRF token.
    registerBackchannelLogoutRoute(app, this.name, {
      handler: (req, res) => this.handleBackchannelLogout(req, res),
      limiter: backchannelLimiter,
    });
  }

  /**
   * Return the authenticator this provider contributes to the chain.
   *
   * It covers the bearer path only — a machine client presenting an OIDC
   * access token on the request. The browser flow is the redirect/callback
   * pair above, which establishes a session and is then served by the session
   * authenticator that fronts the chain.
   *
   * persistsSession is false: a token in a header proves the caller for this
   * request and nothing more.
   */
  getAuthenticator(app?: OidcAppLike): Authenticator {
    this.registerAuthenticationRoutes(app);
    return {
      id: this.getId(),
      persistsSession: false,
      // Every OIDC user is admin until group-to-role mapping is configured.
      grantedRole: {
        role: highestConfiguredOidcRole(this.configuration) ?? 'viewer',
        explicit: isOidcRoleMappingConfigured(this.configuration),
      },
      mapsRolesFromClaims: isOidcRoleMappingConfigured(this.configuration),
      authenticate: (req: AuthRequest) => this.authenticateBearer(req),
    };
  }

  /**
   * Resolve an `Authorization: Bearer` access token to a principal, or
   * undefined so the chain moves on.
   */
  authenticateBearer(req: AuthRequest): Promise<AuthenticatedPrincipal | undefined> {
    this.log.debug('Executing oidc strategy');
    const rawAuthorization = req.headers?.authorization;
    const authorization = Array.isArray(rawAuthorization) ? rawAuthorization[0] : rawAuthorization;
    const accessToken = authorization?.match(/^Bearer\s+(\S+)$/)?.[1] ?? '';
    if (accessToken === '') {
      this.log.debug('No bearer token provided');
      return Promise.resolve(undefined);
    }
    if (!this.configuration.bearer) {
      this.warnBearerDisabled();
      return Promise.resolve(undefined);
    }

    return new Promise((resolve) => {
      void this.verify(accessToken, (error, user) => {
        if (error || !user) {
          this.log.warn('Bearer token validation failed');
          resolve(undefined);
          return;
        }
        this.log.debug('Bearer token validated');
        resolve({
          kind: 'oidc',
          username: user.username,
          ...(user.identityId === undefined ? {} : { identityId: user.identityId }),
          ...(user.role === undefined ? {} : { role: user.role }),
        });
      });
    });
  }

  /** Warn about a rejected Bearer header at most once per interval. */
  private warnBearerDisabled(): void {
    const now = Date.now();
    if (now - this.lastBearerDisabledWarningAt < BEARER_DISABLED_WARNING_INTERVAL_MS) {
      return;
    }
    this.lastBearerDisabledWarningAt = now;
    this.log.warn(
      `OIDC bearer authentication is disabled; set DD_AUTH_OIDC_${this.name.toUpperCase()}_BEARER=true`,
    );
  }

  getStrategyDescription() {
    return {
      type: 'oidc',
      name: this.name,
      redirect: this.configuration.redirect,
      logoutUrl: this.logoutUrl || this.configuration.logouturl,
    };
  }

  getAllowedAuthorizationRedirects() {
    const strictEndpoints = new Set<string>();
    const allowedOrigins = new Set<string>();

    const discoveryUrl = parseHttpUrl(this.configuration.discovery);
    if (discoveryUrl) {
      allowedOrigins.add(discoveryUrl.origin);
    }

    if (this.client && typeof this.client.serverMetadata === 'function') {
      const serverMetadata = this.client.serverMetadata();
      const authorizationEndpoint = parseHttpUrl(serverMetadata.authorization_endpoint);
      if (authorizationEndpoint) {
        strictEndpoints.add(toEndpointKey(authorizationEndpoint));
        allowedOrigins.add(authorizationEndpoint.origin);
      }
      const issuerUrl = parseHttpUrl(serverMetadata.issuer);
      if (issuerUrl) {
        allowedOrigins.add(issuerUrl.origin);
      }
    }

    return { strictEndpoints, allowedOrigins };
  }

  isAllowedAuthorizationRedirect(authUrl: URL) {
    // Stryker disable next-line ConditionalExpression,BlockStatement: unreachable as a rejecting guard. strictEndpoints only holds keys built at Oidc.ts:823 from parseHttpUrl results (http or https only, Oidc.ts:221), and toEndpointKey (Oidc.ts:242) starts with the URL origin, so a non-http(s) URL can never equal one and the final strictEndpoints.has at Oidc.ts:845 returns false for it
    if (authUrl.protocol !== 'http:' && authUrl.protocol !== 'https:') {
      return false;
    }
    const { strictEndpoints } = this.getAllowedAuthorizationRedirects();
    return strictEndpoints.has(toEndpointKey(authUrl));
  }

  async redirect(req: OidcRedirectRequest, res: Response): Promise<void> {
    try {
      await this.ensureClientInitialized();
      const openidClient = await this.getOpenIdClient();
      const codeVerifier = openidClient.randomPKCECodeVerifier();
      const codeChallenge = await openidClient.calculatePKCECodeChallenge(codeVerifier);
      const state = uuid();
      const sessionKey = this.getSessionKey();
      // An empty id is falsy at the `if (sessionLockKey)` use site, so it needs no check of its own.
      const sessionLockKey = typeof req.sessionID === 'string' ? req.sessionID : undefined;

      if (!req.session) {
        this.log.warn('Unable to initialize OIDC checks because no session is available');
        sendErrorResponse(res, 500, 'Unable to initialize OIDC session');
        return;
      }
      const authUrl = openidClient.buildAuthorizationUrl(this.getInitializedClient(), {
        redirect_uri: `${getPublicUrl(req)}/auth/oidc/${this.name}/cb`,
        scope: this.configuration.scope ?? DEFAULT_OIDC_SCOPE,
        code_challenge_method: 'S256',
        code_challenge: codeChallenge,
        state,
      }).href;
      this.log.debug(`Build redirection url [${redactUrlParams(authUrl)}]`);
      const parsedAuthUrl = parseHttpUrl(authUrl);
      if (!parsedAuthUrl || !this.isAllowedAuthorizationRedirect(parsedAuthUrl)) {
        this.log.warn(
          `OIDC authorization redirect URL is not allowed for strategy ${sessionKey} (${redactUrlParams(authUrl)})`,
        );
        sendErrorResponse(res, 500, 'Unable to initialize OIDC session');
        return;
      }

      const persistOidcChecks = async () => {
        await reloadSessionIfPossible(req.session);

        if (!req.session.oidc || typeof req.session.oidc !== 'object') {
          req.session.oidc = {};
        }
        const pendingChecks = normalizePendingChecks(req.session.oidc[sessionKey]);
        pendingChecks[state] = {
          state,
          codeVerifier,
          createdAt: Date.now(),
        };
        req.session.oidc[sessionKey] = {
          pending: normalizePendingChecks({ pending: pendingChecks }),
        };

        await saveSessionIfPossible(req.session);
      };

      if (sessionLockKey) {
        await withOidcSessionLock(sessionLockKey, persistOidcChecks);
      } else {
        await persistOidcChecks();
      }
      const { strictEndpoints, allowedOrigins } = this.getAllowedAuthorizationRedirects();
      res.json({
        redirect: authUrl,
        strictEndpoints: [...strictEndpoints],
        allowedOrigins: [...allowedOrigins],
      });
    } catch (e: unknown) {
      this.log.warn(`Unable to initialize OIDC session (${sanitizeOidcErrorMessage(e)})`);
      sendErrorResponse(res, 500, 'Unable to initialize OIDC session');
    }
  }

  async callback(req: OidcCallbackRequest, res: Response): Promise<void> {
    const loginVerificationStartedAt = process.hrtime.bigint();
    try {
      this.log.debug('Validate callback data');
      const openidClient = await this.getOpenIdClient();
      const sessionKey = this.getSessionKey();
      await reloadSessionIfPossible(req.session);
      const callbackData = this.validateCallbackData(req, res, sessionKey);
      if (!callbackData) {
        this.recordLoginMetrics('invalid', loginVerificationStartedAt);
        return;
      }

      await this.ensureClientInitialized();
      const tokenSet = await openidClient.authorizationCodeGrant(
        this.getInitializedClient(),
        callbackData.callbackUrl,
        {
          pkceCodeVerifier: callbackData.oidcCheck.codeVerifier,
          expectedState: callbackData.oidcCheck.state,
        },
      );
      if (!tokenSet.access_token) {
        throw new Error('Access token is missing from OIDC authorization response');
      }

      // Resolve and gate the user before the session is regenerated or any
      // principal is written, so a denied user never gets a session.
      this.log.debug('Get user info');
      const idTokenClaims = tokenSet.claims?.();
      const user = await this.getUserFromAccessToken(
        tokenSet.access_token,
        idTokenClaims?.sub,
        idTokenClaims as Record<string, unknown> | undefined,
      );

      const metadata = this.getInitializedClient().serverMetadata();
      const idpSid = readIdpSessionValue(idTokenClaims?.sid);
      const idpSub = readIdpSessionValue(idTokenClaims?.sub);
      const recordsIdpSession = idpSid !== undefined || idpSub !== undefined;
      const idpIss = recordsIdpSession ? readIdpSessionValue(metadata.issuer) : undefined;
      const idpClientId = recordsIdpSession
        ? readIdpSessionValue(this.configuration.clientid)
        : undefined;
      const sessionUser: OidcAuthenticatedUser = {
        ...user,
        ...(idpSid === undefined ? {} : { idpSid }),
        ...(idpSub === undefined ? {} : { idpSub }),
        ...(idpIss === undefined ? {} : { idpIss }),
        ...(idpClientId === undefined ? {} : { idpClientId }),
      };

      // The IdP may have logged this session out while the login was still in
      // flight: the logout found no session to end and left a marker. Checked
      // as late as possible, after UserInfo and right before the session is saved.
      const loggedOutSid = idTokenClaims?.sid;
      if (
        typeof loggedOutSid === 'string' &&
        this.logoutMarkers.has(ExpiringKeySet.keyFor(metadata.issuer, loggedOutSid), Date.now())
      ) {
        this.log.warn(
          `OIDC login refused for strategy ${this.getSessionKey()}: the identity provider already logged that session out`,
        );
        this.recordLoginMetrics('invalid', loginVerificationStartedAt);
        sendErrorResponse(res, 401, 'Authentication failed');
        return;
      }

      const rememberMePreference = req.session?.rememberMe;
      await this.persistCallbackSession(
        req,
        sessionKey,
        callbackData.pendingChecks,
        callbackData.callbackState,
        rememberMePreference,
      );

      await enforceConcurrentSessionLimit({
        username: user.username,
        identityId: user.identityId,
        maxConcurrentSessions: getMaxConcurrentSessionsPerUser(),
        sessionStore: req.sessionStore,
        currentSessionId: req.sessionID,
      });

      this.completeLogin(req, res, sessionUser, loginVerificationStartedAt);
    } catch (err: unknown) {
      if (err instanceof OidcAccessDeniedError) {
        this.log.warn(
          `OIDC login denied by access policy for strategy ${this.getSessionKey()} (${err.reason})`,
        );
        this.recordLoginMetrics('invalid', loginVerificationStartedAt);
        sendErrorResponse(res, 403, 'Access denied');
        return;
      }
      this.log.warn(`Error when logging the user [${sanitizeOidcErrorMessage(err)}]`);
      this.recordLoginMetrics('error', loginVerificationStartedAt);
      sendErrorResponse(res, 401, 'Authentication failed');
    }
  }

  respondAuthenticationError(res: Response, message: string): void {
    sendErrorResponse(res, 401, message);
  }

  validateCallbackData(
    req: OidcCallbackRequest,
    res: Response,
    sessionKey: string,
  ): OidcCallbackValidationResult | undefined {
    const oidcChecks = req.session?.oidc?.[sessionKey];
    if (!oidcChecks) {
      this.log.warn(
        `OIDC checks are missing from session for strategy ${sessionKey}; ask user to restart authentication`,
      );
      this.respondAuthenticationError(
        res,
        'OIDC session is missing or expired. Please retry authentication.',
      );
      return undefined;
    }

    const callbackUrl = new URL(req.originalUrl || req.url, `${getPublicUrl(req)}/`);
    const callbackState = callbackUrl.searchParams.get('state');
    if (!isValidStateToken(callbackState)) {
      this.log.warn(`OIDC callback is missing state parameter for strategy ${sessionKey}`);
      this.respondAuthenticationError(
        res,
        'OIDC callback is missing state. Please retry authentication.',
      );
      return undefined;
    }

    const pendingChecks = normalizePendingChecks(oidcChecks);
    if (!Object.hasOwn(pendingChecks, callbackState)) {
      this.log.warn(`OIDC callback state not found in pending checks for strategy ${sessionKey}`);
      this.respondAuthenticationError(
        res,
        'OIDC session state mismatch or expired. Please retry authentication.',
      );
      return undefined;
    }

    const oidcCheck = pendingChecks[callbackState];
    if (!oidcCheck?.codeVerifier) {
      this.log.warn(
        `OIDC callback state does not match active session checks for strategy ${sessionKey} (pending=${Object.keys(pendingChecks).length})`,
      );
      this.respondAuthenticationError(
        res,
        'OIDC session state mismatch or expired. Please retry authentication.',
      );
      return undefined;
    }

    return {
      callbackUrl,
      callbackState,
      pendingChecks,
      oidcCheck,
    };
  }

  buildNextOidcChecks(
    session: OidcSessionLike | undefined,
    sessionKey: string,
    pendingChecks: OidcPendingChecks,
    callbackState: string,
  ): Record<string, OidcSessionEntry> {
    const nextOidcChecks =
      session?.oidc && typeof session.oidc === 'object' ? { ...session.oidc } : {};
    if (Object.keys(nextOidcChecks).length === 0) {
      return nextOidcChecks;
    }

    const remainingChecks = createPendingChecksRecord();
    Object.entries(pendingChecks).forEach(([state, check]) => {
      if (state !== callbackState) {
        remainingChecks[state] = check;
      }
    });

    if (Object.keys(remainingChecks).length > 0) {
      nextOidcChecks[sessionKey] = {
        pending: remainingChecks,
      };
    } else {
      // delete of an absent key is a no-op, so no existence guard is needed
      delete nextOidcChecks[sessionKey];
    }

    return nextOidcChecks;
  }

  async persistCallbackSession(
    req: OidcCallbackRequest,
    sessionKey: string,
    pendingChecks: OidcPendingChecks,
    callbackState: string,
    rememberMePreference: boolean | undefined,
  ): Promise<void> {
    const nextOidcChecks = this.buildNextOidcChecks(
      req.session,
      sessionKey,
      pendingChecks,
      callbackState,
    );

    await regenerateSessionIfPossible(req.session);

    if (!req.session) {
      return;
    }

    if (Object.keys(nextOidcChecks).length > 0) {
      req.session.oidc = nextOidcChecks;
    } else if (req.session.oidc && Object.hasOwn(req.session.oidc, sessionKey)) {
      delete req.session.oidc[sessionKey];
    }

    if (typeof rememberMePreference === 'boolean') {
      req.session.rememberMe = rememberMePreference;
    }

    await saveSessionIfPossible(req.session);
  }

  applyRememberMePreference(session: OidcSessionLike | undefined): void {
    if (!session?.cookie) {
      return;
    }

    if (session.rememberMe) {
      session.cookie.maxAge = 3600 * 1000 * 24 * 30;
      return;
    }

    session.cookie.expires = false as unknown as Date;
    session.cookie.maxAge = null;
  }

  /**
   * Write the authenticated identity into the session and send the browser on.
   *
   * This used to be `req.login()`, which regenerated the session a second time
   * — persistCallbackSession has already regenerated it — and wiped the
   * remember-me preference that was set moments earlier, so the 30-day cookie
   * never survived to be applied. Writing the principal directly leaves the
   * session persistCallbackSession created intact, and express-session saves it
   * before the redirect is flushed.
   */
  completeLogin(
    req: OidcCallbackRequest,
    res: Response,
    user: OidcAuthenticatedUser,
    loginVerificationStartedAt: bigint,
  ): void {
    this.log.debug('Persist the authenticated session');
    const principal: AuthenticatedPrincipal = {
      kind: 'oidc',
      username: user.username,
      providerId: this.getId(),
      ...(user.identityId === undefined ? {} : { identityId: user.identityId }),
      ...(user.role === undefined ? {} : { role: user.role }),
      ...(user.idpSid === undefined ? {} : { idpSid: user.idpSid }),
      ...(user.idpSub === undefined ? {} : { idpSub: user.idpSub }),
      ...(user.idpIss === undefined ? {} : { idpIss: user.idpIss }),
      ...(user.idpClientId === undefined ? {} : { idpClientId: user.idpClientId }),
      // When this login completed: a back-channel logout never ends a newer one.
      issuedAt: Date.now(),
    };
    writeSessionPrincipal(req as unknown as AuthRequest, principal);
    req.principal = principal;

    // Apply remember-me preference stored before OIDC redirect
    this.applyRememberMePreference(req.session);
    this.log.debug('User authenticated => redirect to app');
    this.recordLoginMetrics('success', loginVerificationStartedAt);
    res.redirect(getPublicUrl(req) || '/');
  }

  async verify(accessToken: string, done: OidcVerifyDone): Promise<void> {
    const verifyStartedAt = process.hrtime.bigint();
    try {
      const { subject } = await this.verifyBearerAccessToken(accessToken);
      const user = await this.getUserFromAccessToken(accessToken, subject);
      this.recordLoginMetrics('success', verifyStartedAt);
      done(null, user);
    } catch (e: unknown) {
      this.log.warn(`Error when validating the user access token (${sanitizeOidcErrorMessage(e)})`);
      this.recordLoginMetrics('invalid', verifyStartedAt);
      done(null, false);
    }
  }

  getBearerAudiences(): string[] {
    return (this.configuration.beareraudiences ?? '')
      .split(',')
      .map((audience) => audience.trim())
      .filter((audience) => audience !== '');
  }

  getBearerKeyResolver(jwksUri: string): JWTVerifyGetKey {
    if (this.bearerJwks?.uri !== jwksUri) {
      const getKey = createRemoteJWKSet(new URL(jwksUri), {
        timeoutDuration: this.configuration.timeout,
        ...(this.oidcFetch ? { [joseCustomFetch]: this.oidcFetch as never } : {}),
      });
      this.bearerJwks = { uri: jwksUri, getKey };
    }
    return this.bearerJwks.getKey;
  }

  /**
   * Prove a bearer access token was issued by the configured IdP for this
   * client. Userinfo alone is not enough: any token the IdP minted for any
   * client would pass it.
   */
  async verifyBearerAccessToken(accessToken: string) {
    const openidClient = await this.getOpenIdClient();
    await this.ensureClientInitialized();
    const client = this.getInitializedClient();
    const metadata = client.serverMetadata();
    const context: BearerBindingContext = {
      issuer: metadata.issuer,
      clientId: this.configuration.clientid,
      audiences: this.getBearerAudiences(),
      ...(metadata.jwks_uri ? { getKey: this.getBearerKeyResolver(metadata.jwks_uri) } : {}),
      ...(metadata.introspection_endpoint
        ? {
            introspect: async (token: string) =>
              (await openidClient.tokenIntrospection(client, token)) as Record<string, unknown>,
          }
        : {}),
    };
    return verifyBearerBinding(accessToken, context);
  }

  /**
   * What a logout token is checked against: this provider's issuer and client,
   * the one algorithm its ID tokens are configured for, and its signing keys.
   * An HS* algorithm is verified with the client secret, as for an ID token.
   */
  getLogoutTokenContext(): LogoutTokenContext {
    const metadata = this.getInitializedClient().serverMetadata();
    const algorithm = this.configuration.idtokensignedalg ?? DEFAULT_ID_TOKEN_SIGNED_ALG;
    let key: LogoutTokenContext['key'];
    if (algorithm.startsWith('HS')) {
      key = new TextEncoder().encode(this.configuration.clientsecret);
    } else if (metadata.jwks_uri) {
      key = this.getBearerKeyResolver(metadata.jwks_uri);
    } else {
      throw new Error('The OIDC provider publishes no jwks_uri to verify a logout token with');
    }
    return {
      issuer: metadata.issuer,
      clientId: this.configuration.clientid,
      algorithm,
      key,
      replayCache: this.logoutTokenReplayCache,
    };
  }

  private recordBackchannelLogoutAudit(sessions: number, incomplete: boolean): void {
    try {
      recordAuditEvent({
        action: 'auth-sessions-revoked',
        status: incomplete ? 'info' : 'success',
        containerName: 'authentication',
        details: `reason=idp-backchannel-logout; provider=${sanitizeLogParam(this.name)}; sessions=${sessions}${incomplete ? '; incomplete' : ''}`,
      });
    } catch (error: unknown) {
      this.log.warn(
        `Unable to record the back-channel logout audit entry (${sanitizeOidcErrorMessage(error)})`,
      );
    }
  }

  /** A full table is not the caller's fault: ask the IdP to deliver the token again later. */
  private sendRetryLater(res: Response, retryAfterSeconds: number): void {
    this.log.warn(
      `OIDC back-channel logout deferred for strategy ${this.getSessionKey()}: the table of recent logouts is full`,
    );
    res.set('Retry-After', String(retryAfterSeconds));
    res.status(503).json({ error: 'temporarily_unavailable' });
  }

  /**
   * POST /auth/oidc/<name>/backchannel-logout (OpenID Connect Back-Channel
   * Logout 1.0). The identity provider calls it when a person signs out or is
   * disabled there, and the sessions that login opened end through the same
   * revocation that signing out elsewhere uses. A valid token that matches no
   * session is still a success, as the specification asks.
   *
   * A refusal is always the same `invalid_request` body; the check that failed
   * goes to the log by name, and the token never does.
   */
  async handleBackchannelLogout(req: Request, res: Response): Promise<void> {
    res.set('Cache-Control', 'no-store');
    let verified: Awaited<ReturnType<typeof verifyLogoutToken>>;
    let context: LogoutTokenContext;
    try {
      const logoutToken = await readLogoutTokenParameter(req, res);
      await this.ensureClientInitialized();
      context = this.getLogoutTokenContext();
      verified = await verifyLogoutToken(logoutToken, context);
    } catch (error: unknown) {
      if (error instanceof LogoutTokenError) {
        this.log.warn(
          `OIDC back-channel logout refused for strategy ${this.getSessionKey()} (${sanitizeLogParam(error.reason)})`,
        );
        sendInvalidRequest(res);
        return;
      }
      if (error instanceof LogoutTokenCapacityError) {
        this.sendRetryLater(res, error.retryAfterSeconds);
        return;
      }
      this.log.warn(
        `Unable to process an OIDC back-channel logout for strategy ${this.getSessionKey()} (${sanitizeOidcErrorMessage(error)})`,
      );
      res.status(500).json({ error: 'server_error' });
      return;
    }

    const { sid, sub, iat, replayKey } = verified;

    // Whether or not a session matches, a logout of one provider session is
    // remembered, so a login of that session still in flight is refused when
    // it reaches the callback. Only a sid gets one: a sub marker would keep the
    // person from signing in again.
    if (sid !== undefined) {
      const nowMs = Date.now();
      const marker = this.logoutMarkers.add(
        ExpiringKeySet.keyFor(context.issuer, sid),
        nowMs,
        nowMs + LOGOUT_MARKER_TTL_MS,
      );
      if (marker === 'full') {
        this.logoutTokenReplayCache.forget(replayKey);
        this.sendRetryLater(res, this.logoutMarkers.retryAfterSeconds(nowMs));
        return;
      }
    }

    let revoked: number;
    try {
      const sessionStore = (req as AuthRequest).sessionStore as SessionStoreLike | undefined;
      if (sessionStore === undefined) {
        throw new Error('no session store is available');
      }
      revoked = await destroyOidcSessionsForIdpLogout({
        providerId: this.getId(),
        issuer: context.issuer,
        clientId: context.clientId,
        sid,
        sub,
        // A retry of this token must not take a login newer than the logout.
        notAfterMs: (iat + LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS) * 1000,
        sessionStore,
      });
    } catch (error: unknown) {
      // The provider will present the token again, and it has to be let in.
      this.logoutTokenReplayCache.forget(replayKey);
      const destroyed = (error as { destroyed?: unknown }).destroyed;
      if (typeof destroyed === 'number' && destroyed > 0) {
        this.recordBackchannelLogoutAudit(destroyed, true);
      }
      this.log.warn(
        `Unable to end the sessions of an OIDC back-channel logout for strategy ${this.getSessionKey()} (${sanitizeOidcErrorMessage(error)})`,
      );
      res.status(500).json({ error: 'server_error' });
      return;
    }

    if (revoked > 0) {
      this.recordBackchannelLogoutAudit(revoked, false);
    }
    this.log.info(
      `OIDC back-channel logout for strategy ${this.getSessionKey()} ended ${revoked} session(s)`,
    );
    res.status(200).end();
  }

  recordLoginMetrics(outcome: 'success' | 'invalid' | 'locked' | 'error', startedAt: bigint): void {
    recordAuthLogin(outcome, 'oidc');
    observeAuthLoginDuration(outcome, 'oidc', getElapsedSeconds(startedAt));
  }

  /**
   * Group options need a groups claim, and some IdPs (Authelia, Dex) only send
   * it when the `groups` scope is requested. Drydock doesn't add that scope
   * itself, so say so once, on the first user, when the claim is absent.
   */
  private warnIfGroupClaimMissing(claims: Record<string, unknown>): void {
    if (this.groupClaimChecked) {
      return;
    }
    this.groupClaimChecked = true;
    if (
      usesOidcGroupClaim(this.configuration) &&
      isOidcGroupClaimMissing(this.configuration, claims)
    ) {
      this.log.warn(
        'OIDC group options are set but the groups claim is missing from the first login; ' +
          'your IdP may need the groups scope, e.g. DD_AUTH_OIDC_<name>_SCOPE="openid email profile groups", ' +
          'or GROUPCLAIM may name a different claim',
      );
    }
  }

  async getUserFromAccessToken(
    accessToken: string,
    expectedSubject?: string,
    idTokenClaims?: Record<string, unknown>,
  ): Promise<OidcAuthenticatedUser> {
    const openidClient = await this.getOpenIdClient();
    await this.ensureClientInitialized();
    const subjectCheck =
      expectedSubject !== undefined && expectedSubject !== ''
        ? expectedSubject
        : openidClient.skipSubjectCheck;
    const userInfo = await openidClient.fetchUserInfo(
      this.getInitializedClient(),
      accessToken,
      subjectCheck,
    );
    // email_verified only vouches for the email it arrived with. If userinfo
    // supplies a different email than the ID token, drop the ID token's
    // verification claim so it cannot be paired with the other address.
    const claims: Record<string, unknown> = { ...idTokenClaims, ...userInfo };
    if (
      userInfo.email_verified === undefined &&
      typeof userInfo.email === 'string' &&
      idTokenClaims?.email !== userInfo.email
    ) {
      delete claims.email_verified;
    }
    this.warnIfGroupClaimMissing(claims);
    enforceOidcAccessPolicy(this.configuration, claims);
    const role = resolveOidcRole(this.configuration, claims);
    const username = userInfo.email || userInfo.sub || 'unknown';
    // Only a user that passed the access policy gets an identity. The subject
    // was checked against the ID token (login) or the verified bearer token.
    const identity =
      typeof userInfo.sub === 'string' && userInfo.sub !== ''
        ? linkOidcIdentity({
            issuer: this.getInitializedClient().serverMetadata().issuer,
            subject: userInfo.sub,
            username,
          })
        : undefined;
    return {
      username,
      ...(identity === undefined ? {} : { identityId: identity.id }),
      ...(role === undefined ? {} : { role }),
    };
  }
}

export default Oidc;
