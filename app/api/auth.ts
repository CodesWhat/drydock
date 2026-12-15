import { STATUS_CODES } from 'node:http';
import express, { type Application, type NextFunction, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import session from 'express-session';
import { getServerConfiguration } from '../configuration/index.js';
import log from '../log/index.js';
import { getErrorMessage } from '../util/error.js';
import { destroyOtherSubjectSessions } from '../util/session-limit.js';
import {
  acknowledgeApiKeyReview,
  flagApiKeyReviewIfNeeded,
  isApiKeyReviewPending,
} from './api-key-review.js';
import { recordLoginAuditEvent } from './auth-audit.js';
import {
  acquireHeaderAttemptSlot,
  authenticateLogin,
  clearLoginLockoutsAfterSuccess,
  getBasicHeaderIdentity,
  hasBasicAuthorizationHeader,
  initializeLoginLockoutState,
  rejectFailedHeaderAuthentication,
  rejectIfLockedOut,
  resetLoginLockoutStateForTests,
} from './auth-lockout.js';
import { applyRememberMe, getRememberMePreference, setRememberMe } from './auth-remember-me.js';
import {
  configureSessionLimits,
  DEFAULT_SESSION_DAYS,
  enforceSessionLimitBeforeLogin,
  getCookieMaxAge,
  getSessionSecretKey,
  REMEMBER_ME_DAYS,
} from './auth-session.js';
import {
  getAuthStatus,
  getLogoutRedirectUrl,
  isAuthenticationReady,
  registerAuthenticators,
  resetAuthenticatorsForTests,
} from './auth-strategies.js';
import type { AuthRequest } from './auth-types.js';
import {
  type AuthenticationOutcome,
  authenticateRequest,
  getAuthenticationFailureStatus,
  isAuthenticationRejection,
  isBasicHeaderAuthenticationRegistered,
  wereVerifiedCredentialsDeclined,
} from './authenticator-chain.js';
import { requireSameOriginForMutations } from './csrf.js';
import { sendErrorResponse } from './error-response.js';
import { requireJsonContentTypeForMutations, shouldParseJsonBody } from './json-content-type.js';
import {
  ANONYMOUS_USERNAME,
  type AuthenticatedPrincipal,
  getIdentityUsername,
  getPrincipal,
  isAuthenticated,
  isLoginSessionEligible,
} from './principal.js';
import { resolveHumanRole } from './principal-role.js';
import {
  createAuthenticatedRouteRateLimitKeyGenerator,
  isIdentityAwareRateLimitKeyingEnabled,
  isRequestAuthenticated,
} from './rate-limit-key.js';
import { ROLE_SCOPES, type Role } from './roles.js';
import { SESSION_COOKIE_NAME } from './session-cookie.js';
import {
  clearSessionPrincipal,
  restoreSessionPrincipal,
  writeSessionPrincipal,
} from './session-principal.js';
import { reconcileBasicCredentialFingerprints, revokeOtherSessions } from './session-revocation.js';
import { SessionStore } from './session-store.js';
import { cancelLoginChallenge, createLoginChallengeCompletion } from './totp-challenge-routes.js';

const router = express.Router();

const AUTH_USER_CACHE_CONTROL = 'private, no-cache, no-store, must-revalidate';
const LOGIN_SESSION_ERROR_RESPONSE = 'Unable to establish session';
const LOGIN_SUCCESS_AUDIT_MESSAGE = 'Login succeeded';
let sessionMiddleware: ReturnType<typeof session> | undefined;

/** Settles a login attempt: true when a session was minted, false when it was refused with an error. */
type LoginFinish = (established: boolean) => void;
type LoginErrorHandler = (errorMessage: string, options?: { logWarning?: boolean }) => void;

export { isAuthenticationReady };

export function getSessionMiddleware() {
  return sessionMiddleware;
}

export function _resetLoginLockoutStateForTests(): void {
  resetLoginLockoutStateForTests();
}

export function _resetAuthenticatorsForTests(): void {
  resetAuthenticatorsForTests();
}

/**
 * Reject a request nothing in the chain accepted.
 *
 * Reproduces passport's allFailed(): the status an authenticator named or 401,
 * and the bare status text as the body, with no JSON envelope and no
 * Content-Type. Drydock suppressed Basic's WWW-Authenticate challenge so
 * browsers never raised the native credential prompt, and no authenticator
 * names one, so no challenge header is sent either.
 */
function rejectUnauthenticated(req: AuthRequest, res: Response, status?: number): void {
  const resolved = status ?? getAuthenticationFailureStatus(req);
  res.statusCode = resolved;
  res.end(STATUS_CODES[resolved]);
}

export async function requireAuthentication(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  if (isAuthenticated(req)) {
    next();
    return;
  }

  // A Basic header on any route is a password guess, so it draws on the same
  // account and IP budgets as POST /auth/login and is refused while locked.
  // With no Basic authenticator in the chain nothing checks the password, so
  // the header is not a guess and must not feed a lockout.
  const basicHeader = hasBasicAuthorizationHeader(req) && isBasicHeaderAuthenticationRegistered();
  if (basicHeader && rejectIfLockedOut(req, res, getBasicHeaderIdentity(req))) {
    return;
  }

  // Password verification is slow, so the lockout check above passes every
  // request that arrives before the first failure counts. Header attempts
  // have a concurrency cap of their own to bound that window.
  const releaseSlot = basicHeader
    ? acquireHeaderAttemptSlot(req, res, getBasicHeaderIdentity(req))
    : undefined;
  if (basicHeader && releaseSlot === undefined) {
    return;
  }

  let outcome: AuthenticationOutcome;
  try {
    outcome = await authenticateRequest(req);
  } catch (error: unknown) {
    releaseSlot?.();
    next(error);
    return;
  }
  releaseSlot?.();

  // A terminal rejection answers with the status the authenticator named and
  // never consults the rest of the chain, so a bad API key cannot be rescued
  // by a session cookie riding along on the same request.
  if (isAuthenticationRejection(outcome)) {
    rejectUnauthenticated(req, res, outcome.status);
    return;
  }

  if (outcome === undefined) {
    // A correct password the authenticator declined (second factor due) is
    // not a failed guess.
    if (basicHeader && !wereVerifiedCredentialsDeclined(req)) {
      rejectFailedHeaderAuthentication(req, res, (response) =>
        rejectUnauthenticated(req, response as Response),
      );
      return;
    }
    rejectUnauthenticated(req, res);
    return;
  }

  if (basicHeader && outcome.kind === 'basic') {
    clearLoginLockoutsAfterSuccess(req, outcome.username);
  } else if (basicHeader && !wereVerifiedCredentialsDeclined(req)) {
    // Something else (a session cookie riding along) authenticated the request,
    // but the Basic header was still a wrong guess and counts like one. Only a
    // lockout it trips is answered; otherwise the request carries on.
    rejectFailedHeaderAuthentication(req, res, () => next());
    return;
  }

  next();
}

const AUTH_STRATEGIES_TOMBSTONE_MESSAGE =
  'GET /auth/strategies was removed in v1.8.0. Use GET /api/v1/auth/status instead.';

/**
 * GET /auth/strategies was a legacy response-shape alias for GET
 * /api/v1/auth/status ({ strategies, warnings } instead of { providers,
 * errors }). Deprecated in v1.6.0, removed in v1.8.0 -- see DEPRECATIONS.md.
 * Registered ahead of requireAuthentication below so it answers 410 whether
 * or not the caller is authenticated, the same tombstone shape and helper
 * the unversioned /api/* aliases use in app/api/index.ts, instead of falling
 * through to the SPA shell or a bare 401.
 * @param _req
 * @param res
 */
function getAuthStrategiesTombstone(_req: Request, res: Response): void {
  sendErrorResponse(res, 410, {
    message: AUTH_STRATEGIES_TOMBSTONE_MESSAGE,
    details: {
      migration: '/api/v1/auth/status',
      docs: 'https://getdrydock.com/docs/deprecations#legacy-auth-strategies-shape',
    },
  });
}

/**
 * Get current user.
 * @param req
 * @param res
 */
function getUser(req: AuthRequest, res: Response): void {
  const principal = getPrincipal(req);
  const user: {
    username: string;
    role?: Role;
    scopes?: readonly string[];
    apiKeyReviewPending?: true;
    sessionLogin?: true;
  } = {
    username: principal?.username ?? ANONYMOUS_USERNAME,
  };
  if (principal?.kind === 'api-key') {
    user.scopes = principal.scopes;
  } else if (principal) {
    user.role = resolveHumanRole(principal);
    user.scopes = ROLE_SCOPES[user.role];
  }
  if (isApiKeyReviewPending(req)) {
    user.apiKeyReviewPending = true;
  }
  // Same condition revokeOtherSessions accepts: a session with no identity
  // cannot be told apart from its siblings, so it gets no sign-out control.
  if (principal?.kind === 'session' && principal.identity !== undefined) {
    user.sessionLogin = true;
  }
  res.set('Cache-Control', AUTH_USER_CACHE_CONTROL);
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  res.status(200).json(user);
}

function getAuthenticatedUsername(req: AuthRequest): string {
  return getIdentityUsername(req)?.trim() ?? '';
}

function createLoginFinish(resolve: (established: boolean) => void): LoginFinish {
  let completed = false;
  return (established) => {
    // Stryker disable next-line ConditionalExpression,BlockStatement: resolve is a Promise resolver, which ignores every call after the first, so the guard only saves repeat calls
    if (completed) {
      return;
    }
    // Stryker disable next-line BooleanLiteral: same, a Promise resolver ignores repeat calls whether or not the flag is set
    completed = true;
    resolve(established);
  };
}

function handleLoginSuccess(req: AuthRequest, res: Response, finish: LoginFinish): void {
  recordLoginAuditEvent(req, 'success', LOGIN_SUCCESS_AUDIT_MESSAGE);
  getUser(req, res);
  finish(true);
}

function handleLoginError(
  req: AuthRequest,
  res: Response,
  finish: LoginFinish,
  errorMessage: string,
  options?: { logWarning?: boolean },
): void {
  if (options?.logWarning !== false) {
    log.warn(errorMessage);
  }
  recordLoginAuditEvent(req, 'error', errorMessage);
  // A fault can arrive after the principal was written into the session, and
  // the response below still saves that session and sends its cookie. Take
  // the principal back out first, so a login that settles false never leaves
  // a session that authenticates.
  if (req.session) {
    clearSessionPrincipal(req);
  }
  sendErrorResponse(res, 500, LOGIN_SESSION_ERROR_RESPONSE);
  finish(false);
}

function proceedWithLogin(
  req: AuthRequest,
  principal: AuthenticatedPrincipal,
  res: Response,
  finish: LoginFinish,
  failLogin: LoginErrorHandler,
): Promise<void> {
  return new Promise((resolveProceed) => {
    try {
      writeSessionPrincipal(req, principal);
      handleLoginSuccess(req, res, finish);
    } catch (loginError: unknown) {
      failLogin(`Unable to persist login session (${getErrorMessage(loginError)})`);
    }
    resolveProceed();
  });
}

function enforceLoginSessionLimit(
  req: AuthRequest,
  res: Response,
  finish: LoginFinish,
  proceed: () => Promise<void>,
  failLogin: LoginErrorHandler,
): void {
  const authenticatedUsername = getAuthenticatedUsername(req);
  if (authenticatedUsername.length === 0) {
    // Same failure path enforceSessionLimitBeforeLogin takes for a rejected proceed.
    proceed().catch((error: unknown) => {
      const errorMessage = `Unable to enforce session limit before login (${getErrorMessage(error)})`;
      log.warn(errorMessage);
      failLogin(errorMessage, { logWarning: false });
    });
    return;
  }

  try {
    enforceSessionLimitBeforeLogin(req, authenticatedUsername, proceed, (errorMessage) => {
      handleLoginError(req, res, finish, errorMessage, { logWarning: false });
    });
  } catch (enforceError: unknown) {
    failLogin(`Unable to enforce session limit (${getErrorMessage(enforceError)})`);
  }
}

function regenerateSessionForLogin(
  req: AuthRequest,
  onSuccess: () => void,
  failLogin: LoginErrorHandler,
): void {
  if (!req.session || typeof req.session.regenerate !== 'function') {
    failLogin('Unable to regenerate session during login (session unavailable)');
    return;
  }

  let settled = false;
  const settle = (callback: () => void): void => {
    if (settled) {
      return;
    }
    settled = true;
    callback();
  };

  try {
    req.session.regenerate((regenerateError: unknown) => {
      if (regenerateError) {
        settle(() =>
          failLogin(
            `Unable to regenerate session during login (${getErrorMessage(regenerateError)})`,
          ),
        );
        return;
      }

      settle(onSuccess);
    });
  } catch (regenerateError: unknown) {
    settle(() =>
      failLogin(`Unable to regenerate session during login (${getErrorMessage(regenerateError)})`),
    );
  }
}

/**
 * Mint the session for an authenticated principal: regenerate the session id,
 * apply the remember-me choice, enforce the concurrent-session limit, persist
 * the principal and answer with the current user. `revokeOtherSessions` also
 * destroys every other session of the same local subject, which a recovery-code
 * login asks for.
 */
function establishLoginSession(
  req: AuthRequest,
  res: Response,
  principal: AuthenticatedPrincipal,
  rememberMe: boolean,
  options: { revokeOtherSessions: boolean } = { revokeOtherSessions: false },
): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = createLoginFinish(resolve);
    const failLogin: LoginErrorHandler = (errorMessage, errorOptions) =>
      handleLoginError(req, res, finish, errorMessage, errorOptions);

    regenerateSessionForLogin(
      req,
      () => {
        if (!req.session) {
          failLogin('Unable to persist session after regeneration');
          return;
        }

        req.session.rememberMe = rememberMe;
        applyRememberMe(req);
        if (principal.kind === 'basic' && principal.identity.assurance === 'recovery') {
          flagApiKeyReviewIfNeeded(req, principal);
        }

        const proceed = async (): Promise<void> => {
          if (options.revokeOtherSessions && principal.kind === 'basic' && req.sessionStore) {
            await destroyOtherSubjectSessions({
              subjectId: principal.identity.subjectId,
              username: principal.username,
              sessionStore: req.sessionStore,
              currentSessionId: req.sessionID,
            });
          }
          return proceedWithLogin(req, principal, res, finish, failLogin);
        };
        enforceLoginSessionLimit(req, res, finish, proceed, failLogin);
      },
      failLogin,
    );
  });
}

/**
 * Login user (and return it).
 * @param req
 * @param res
 */
async function login(req: AuthRequest, res: Response): Promise<void> {
  const principal = getPrincipal(req);
  if (!isLoginSessionEligible(principal)) {
    rejectUnauthenticated(req, res);
    return;
  }
  await establishLoginSession(req, res, principal, getRememberMePreference(req));
}

/**
 * Logout current user.
 * @param req
 * @param res
 */
function logout(req: AuthRequest, res: Response): void {
  const failLogout = (errorMessage: string): void => {
    log.warn(errorMessage);
    sendErrorResponse(res, 500, 'Unable to clear session');
  };

  try {
    clearSessionPrincipal(req);
  } catch (logoutError: unknown) {
    failLogout(
      `Unable to clear authentication state during logout (${getErrorMessage(logoutError)})`,
    );
    return;
  }

  // Stryker disable next-line OptionalChaining: clearSessionPrincipal above throws when there is no session, so req.session is always set by here
  if (typeof req.session?.regenerate !== 'function') {
    failLogout('Unable to regenerate session during logout (session unavailable)');
    return;
  }

  req.session.regenerate((regenerateError: unknown) => {
    if (regenerateError) {
      failLogout(
        `Unable to regenerate session during logout (${getErrorMessage(regenerateError)})`,
      );
      return;
    }

    res.status(200).json({
      logoutUrl: getLogoutRedirectUrl(),
    });
  });
}

function isTrustProxyEnabled(trustproxy: boolean | number | string): boolean {
  if (trustproxy === true) {
    return true;
  }
  if (typeof trustproxy === 'number') {
    return trustproxy > 0;
  }
  if (typeof trustproxy === 'string') {
    const normalized = trustproxy.trim().toLowerCase();
    return normalized !== '' && normalized !== '0' && normalized !== 'false';
  }
  return false;
}

/**
 * The pre-auth login routes, mounted ahead of the authentication guard: the
 * password step with its own lockout-aware authentication middleware, and the
 * second-factor challenge an enrolled subject completes (or cancels) next. The
 * challenge id is that second step's credential. Exported so an integration
 * test can mount the real routes on a router of its own.
 */
export function registerLoginRoutes(authRouter: express.Router): void {
  authRouter.post('/login', authenticateLogin, login);
  authRouter.put(
    '/login-challenges/:id',
    requireSameOriginForMutations,
    createLoginChallengeCompletion(establishLoginSession),
  );
  authRouter.delete('/login-challenges/:id', requireSameOriginForMutations, cancelLoginChallenge);

  // OIDC login flows set this preference before the provider redirects away.
  // Keep same-origin protection on the unauthenticated pre-auth session.
  authRouter.post('/remember', requireSameOriginForMutations, setRememberMe);
}

/**
 * The /auth rate limiter. Authenticated UI navigations re-read the current
 * user; keep that safe probe from exhausting the public discovery and login
 * budget for clients behind the same address, while every other auth route
 * stays capped. Authentication is checked before request-controlled route data
 * so the request cannot decide whether the security check runs.
 */
export function createAuthRateLimiter(
  keyGenerator?: ReturnType<typeof createAuthenticatedRouteRateLimitKeyGenerator>,
) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100,
    skip: (req: Request) =>
      isRequestAuthenticated(req) && req.method === 'GET' && req.path === '/user',
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false },
    ...(keyGenerator ? { keyGenerator } : {}),
  });
}

/**
 * What every /auth request passes through before any route: the rate limiter,
 * the JSON content-type gate and the 64kb JSON body parser for mutations.
 * Exported so an integration test can mount the real thing.
 */
export function registerAuthRequestHandling(
  authRouter: express.Router,
  authLimiter: ReturnType<typeof createAuthRateLimiter>,
): void {
  authRouter.use(authLimiter);

  const mutationJsonBodyParser = express.json({ limit: '64kb' });
  authRouter.use(requireJsonContentTypeForMutations);
  authRouter.use((req: Request, res: Response, next: NextFunction) => {
    if (shouldParseJsonBody(req.method)) {
      return mutationJsonBodyParser(req, res, next);
    }
    return next();
  });
}

/**
 * Init auth: session middleware, the authenticator chain, and the /auth routes.
 * @returns {*}
 */
export function init(app: Application): void {
  const serverConfiguration = getServerConfiguration();
  configureSessionLimits(serverConfiguration as Record<string, unknown>);
  initializeLoginLockoutState();
  const identityAwareRateLimitKeyGenerator = createAuthenticatedRouteRateLimitKeyGenerator(
    isIdentityAwareRateLimitKeyingEnabled(serverConfiguration as Record<string, unknown>),
  );
  const sessionCookieSameSite = serverConfiguration.cookie?.samesite || 'lax';
  const hasTlsEnabled = serverConfiguration.tls?.enabled === true;
  const hasHttpsConfiguration =
    hasTlsEnabled || isTrustProxyEnabled(serverConfiguration.trustproxy);

  if (sessionCookieSameSite === 'none' && !hasHttpsConfiguration) {
    throw new Error(
      'DD_SERVER_COOKIE_SAMESITE=none requires HTTPS. Enable DD_SERVER_TLS_ENABLED=true or configure DD_SERVER_TRUSTPROXY for HTTPS reverse proxies.',
    );
  }

  const sessionCookieSecure = hasTlsEnabled || sessionCookieSameSite === 'none' ? true : 'auto';
  if (sessionCookieSameSite === 'none') {
    log.warn('DD_SERVER_COOKIE_SAMESITE=none requires HTTPS; forcing secure session cookie');
  }

  const sessionStore = new SessionStore({
    // Keep store retention >= longest auth cookie lifespan (remember-me).
    ttlMs: getCookieMaxAge(REMEMBER_ME_DAYS),
  });

  // Init express session
  sessionMiddleware = session({
    name: SESSION_COOKIE_NAME,
    // roadmap 7-STORE slice 11: sessions live in the same SQLite database as
    // everything else now, so there is exactly one writer and the DR-121
    // mutual-clobber hazard (two independent LokiJS instances autosaving the
    // same file) cannot recur.
    store: sessionStore,
    secret: getSessionSecretKey(),
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      // Scope the session cookie to the sub-path so it is not sent to (or
      // clobbered by) other apps sharing the host behind the same proxy.
      path: serverConfiguration.basepath || '/',
      sameSite: sessionCookieSameSite,
      secure: sessionCookieSecure,
      maxAge: getCookieMaxAge(DEFAULT_SESSION_DAYS),
    },
  });
  app.use(sessionMiddleware);

  // Publish the session identity as req.principal before anything downstream
  // reads it — the outer API rate limiter keys on it and runs ahead of the
  // authentication guard, exactly as it did behind passport.session().
  app.use(restoreSessionPrincipal);

  // Register all authentications
  registerAuthenticators(app);

  // A rotated DD_AUTH_BASIC_*_HASH ends that user's sessions. The revocation
  // markers are written before the first request; row cleanup finishes after.
  reconcileBasicCredentialFingerprints(sessionStore).catch((error: unknown) => {
    log.error(`Unable to reconcile Basic credential fingerprints (${getErrorMessage(error)})`);
  });

  const authLimiter = createAuthRateLimiter(identityAwareRateLimitKeyGenerator);
  registerAuthRequestHandling(router, authLimiter);

  // GET /auth/strategies is a 410 tombstone (see getAuthStrategiesTombstone
  // above) registered ahead of requireAuthentication below, so it answers
  // the same regardless of whether the caller is authenticated.
  router.get('/strategies', getAuthStrategiesTombstone);

  router.get('/status', getAuthStatus);

  // GET /api/auth/methods was a compatibility alias for clients that still
  // called the legacy API path. Deprecated in v1.6.0, removed in v1.7.0 — see
  // DEPRECATIONS.md. It is no longer registered here, so requests now fall
  // through to the unversioned /api/* tombstone in app/api/index.ts.
  app.get('/api/v1/auth/status', authLimiter, getAuthStatus);
  app.get('/api/auth/status', authLimiter, getAuthStatus);

  registerLoginRoutes(router);

  // Routes to protect after this line
  router.use(requireAuthentication);
  router.use(requireSameOriginForMutations);

  router.get('/user', getUser);

  router.post('/api-key-review/acknowledge', acknowledgeApiKeyReview);

  router.post('/sessions/revoke-others', revokeOtherSessions);

  router.post('/logout', logout);

  app.use('/auth', router);
}
