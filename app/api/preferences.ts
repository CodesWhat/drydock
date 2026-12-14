import express, { type Response } from 'express';
import joi from 'joi';
import nocache from 'nocache';
import { preferencesKeyFor, resolveOidcPreferencesKey } from '../store/oidc-identity.js';
import * as uiPreferencesStore from '../store/ui-preferences.js';
import type { AuthRequest } from './auth-types.js';
import { API_ERROR_CODES } from './error-codes.js';
import { sendErrorResponse } from './error-response.js';
import { sanitizeApiError } from './helpers.js';
import { ANONYMOUS_USERNAME, getIdentityUsername, getPrincipal } from './principal.js';
import { scoped } from './route-scopes.js';
import { broadcastPreferencesUpdated } from './sse.js';

const router = express.Router();

// Server-side API contract version for /api/v1/preferences. This is a
// distinct symbol from ui/src/preferences/index.ts's client-side
// PREFERENCES_API_VERSION constant of the same name/value — app/ and ui/
// share no runtime code, so a contract tripwire test in preferences.test.ts
// asserts the two constants (and the OpenAPI enum) agree; a one-sided bump
// fails CI instead of 409ing every sync write at runtime.
export const PREFERENCES_API_VERSION = 1;

// Error code of the 409 returned when a PATCH carries a stale revision. The
// UI matches on it to tell "re-fetch and merge" apart from an API version
// mismatch, which is also a 409.
const PREFERENCES_REVISION_STALE_ERROR = 'PREFERENCES_REVISION_STALE';

const preferencesPatchSchema = joi.object({
  apiVersion: joi.number().valid(PREFERENCES_API_VERSION).required(),
  schemaVersion: joi.number().integer().min(1).required(),
  preferences: joi.object().unknown(true).required(),
  // The revision the client last saw. Omitted means an unconditional write
  // (older clients); present means "only if nobody wrote since".
  revision: joi.number().integer().min(0),
});

// No per-route size validation here: PATCH bodies are already bounded by the
// existing global 256kb express.json() limit applied to all mutating
// /api/v1/* routes (app/api/api.ts's mutationJsonBodyParser), which rejects
// oversized requests with a 413 before this handler ever runs. Fine for
// today's blob sizes (a few KB) — revisit if a future field (e.g. dashboard
// grid layouts) grows large enough to approach that ceiling.

interface PreferencesResponseEnvelope {
  apiVersion: number;
  username: string;
  schemaVersion: number | null;
  preferences: Record<string, unknown> | null;
  updatedAt: string | null;
  revision: number;
}

/**
 * Resolve the username the request's preferences are filed under, or send the
 * 403 that explains why there is none and return undefined.
 *
 * Preference rows are keyed by username, which only names a person. An API
 * key's username is its operator-chosen display name, so it can equal a
 * person's username and would otherwise read or replace that person's row.
 * Synced preferences belong to signed-in people, so a key never resolves to
 * one, whatever name or scope it carries.
 *
 * Anonymous access carries a principal whose kind says it holds no identity,
 * so getIdentityUsername() returns undefined for it and no row is ever filed
 * under the shared 'anonymous' key.
 * @param req
 * @param res
 */
function resolveSyncUsername(req: AuthRequest, res: Response): string | undefined {
  if (getPrincipal(req)?.kind === 'api-key') {
    sendErrorResponse(res, 403, 'Sync is not available to API keys');
    return undefined;
  }
  const username = getIdentityUsername(req)?.trim() || ANONYMOUS_USERNAME;
  if (username === ANONYMOUS_USERNAME) {
    sendErrorResponse(res, 403, 'Sync is not available in anonymous mode');
    return undefined;
  }
  return username;
}

/**
 * The `ui_preferences` key the request's document is filed under.
 *
 * An OIDC user's username can change at the IdP and an old name can be handed
 * to someone else, so their document keys on the linked (issuer, subject)
 * identity instead, which the login recorded on the session or token. A
 * session with no recorded origin, local users and anything not yet linked
 * keep the plain username.
 * The envelope still reports the username, never this key.
 * @param req
 * @param username
 */
function resolvePreferencesKey(req: AuthRequest, username: string): string {
  const principal = getPrincipal(req);
  if (principal?.kind === 'oidc') {
    return resolveOidcKey(username, principal.identityId);
  }
  if (principal?.kind === 'session' && principal.identity?.type === 'oidc') {
    return resolveOidcKey(username, principal.identity.identityId);
  }
  return username;
}

/**
 * The identity id the session or token recorded wins: it still names its own
 * identity after the username was reassigned to another subject. Only a legacy
 * session, minted before the id was carried, looks the identity up by name.
 */
function resolveOidcKey(username: string, identityId: string | undefined): string {
  return identityId === undefined
    ? resolveOidcPreferencesKey(username)
    : preferencesKeyFor({ id: identityId });
}

function buildEnvelope(
  username: string,
  record: uiPreferencesStore.UiPreferencesRecord | null,
): PreferencesResponseEnvelope {
  return {
    apiVersion: PREFERENCES_API_VERSION,
    username,
    schemaVersion: record?.schemaVersion ?? null,
    preferences: record?.preferences ?? null,
    updatedAt: record?.updatedAt ?? null,
    revision: record?.revision ?? 0,
  };
}

/**
 * Get synced UI preferences for the current user.
 * @param req
 * @param res
 */
function getPreferences(req: AuthRequest, res: Response): void {
  const username = resolveSyncUsername(req, res);
  if (username === undefined) {
    return;
  }

  const record = uiPreferencesStore.getPreferences(resolvePreferencesKey(req, username));
  res.status(200).json(buildEnvelope(username, record));
}

/**
 * Replace synced UI preferences for the current user (full-replace semantics).
 * @param req
 * @param res
 */
function updatePreferences(req: AuthRequest, res: Response): void {
  const username = resolveSyncUsername(req, res);
  if (username === undefined) {
    return;
  }

  const body = (req.body ?? {}) as { apiVersion?: unknown };
  if (body.apiVersion !== PREFERENCES_API_VERSION) {
    res.status(409).json({
      error: 'PREFERENCES_API_VERSION_MISMATCH',
      code: API_ERROR_CODES.CONFLICT,
      supportedApiVersion: PREFERENCES_API_VERSION,
    });
    return;
  }

  const validated = preferencesPatchSchema.validate(req.body || {});
  if (validated.error) {
    sendErrorResponse(res, 400, sanitizeApiError(validated.error));
    return;
  }

  const key = resolvePreferencesKey(req, username);
  const record = uiPreferencesStore.replacePreferences(
    key,
    validated.value.schemaVersion,
    validated.value.preferences,
    validated.value.revision,
  );
  if (!record) {
    // Another write landed since the client last read. Tell it where the
    // document stands now so it can re-fetch, merge and try again.
    res.status(409).json({
      error: PREFERENCES_REVISION_STALE_ERROR,
      code: API_ERROR_CODES.STALE_REVISION,
      currentRevision: uiPreferencesStore.getRevision(key),
    });
    return;
  }
  broadcastPreferencesUpdated();
  res.status(200).json(buildEnvelope(username, record));
}

/**
 * Init router.
 * @returns {*}
 */
export function init() {
  router.use(nocache());
  router.get('/', scoped('read', getPreferences));
  router.patch('/', scoped('admin', updatePreferences, { role: 'viewer' }));
  return router;
}
