/**
 * Ending sessions on purpose: when a Basic account's configured password hash
 * changes between starts, and when a signed-in person asks to sign out
 * everywhere else.
 *
 * A local session is tied to its subject, factor version and the subject's
 * `sessions_not_before` marker (`totp-identity.ts`), never to the password, so
 * rotating `DD_AUTH_BASIC_<name>_HASH` would leave old sessions valid for up to
 * thirty days. Authentication is not reloadable, so a start is the only moment
 * a hash can change, and that is when it is compared with the digest the last
 * start recorded.
 */

import type { Response } from 'express';
import log from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import * as registry from '../registry/index.js';
import {
  computeCredentialFingerprint,
  getCredentialFingerprint,
  setCredentialFingerprint,
} from '../store/credential-fingerprint.js';
import { revokeSessionsIssuedBefore } from '../store/totp.js';
import { getErrorMessage } from '../util/error.js';
import {
  destroyOtherOidcSessions,
  destroyOtherSubjectSessions,
  type SessionStoreLike,
} from '../util/session-limit.js';
import { recordAuditEvent } from './audit-events.js';
import type { AuthRequest } from './auth-types.js';
import { sendErrorResponse } from './error-response.js';
import { deriveSubjectId } from './local-subject.js';
import { getPrincipal } from './principal.js';
import { replaceSessionAfterFactorChange } from './totp-session.js';

interface ConfiguredBasicProvider {
  id: string;
  user: string;
  hash: string;
}

function listConfiguredBasicProviders(): ConfiguredBasicProvider[] {
  const providers: ConfiguredBasicProvider[] = [];
  for (const authentication of Object.values(registry.getState().authentication)) {
    const configuration = (authentication as { configuration?: { user?: unknown; hash?: unknown } })
      .configuration;
    if (
      authentication.type !== 'basic' ||
      typeof configuration?.user !== 'string' ||
      typeof configuration.hash !== 'string'
    ) {
      continue;
    }
    providers.push({
      id: authentication.getId(),
      user: configuration.user,
      hash: configuration.hash,
    });
  }
  return providers;
}

function recordAudit(status: 'success' | 'info', details: string, actor: string | undefined): void {
  try {
    recordAuditEvent({
      action: 'auth-sessions-revoked',
      status,
      containerName: 'authentication',
      details,
      ...(actor === undefined ? {} : { actor }),
    });
  } catch (error: unknown) {
    log.warn(`Unable to record the session revocation audit entry (${getErrorMessage(error)})`);
  }
}

async function reconcileProvider(
  provider: ConfiguredBasicProvider,
  sessionStore: SessionStoreLike,
): Promise<void> {
  const subjectId = deriveSubjectId(provider.id, provider.user);
  const fingerprint = computeCredentialFingerprint(provider.hash);
  let stored: string | undefined;
  try {
    stored = getCredentialFingerprint(subjectId);
    if (stored === undefined) {
      // First start with this feature: an upgrade must not sign anyone out.
      setCredentialFingerprint(subjectId, fingerprint);
      return;
    }
    if (stored === fingerprint) {
      return;
    }
    // The marker is what actually ends the sessions, so it is written
    // synchronously, before the server takes a request. A failure leaves the
    // old fingerprint so the next start tries again.
    revokeSessionsIssuedBefore(subjectId, provider.user, Date.now());
  } catch (error: unknown) {
    log.error(
      `Unable to reconcile the password fingerprint of Basic user ${sanitizeLogParam(provider.user)} (${getErrorMessage(error)})`,
    );
    return;
  }

  let destroyed = 0;
  try {
    destroyed = await destroyOtherSubjectSessions({
      subjectId,
      username: provider.user,
      sessionStore,
      currentSessionId: undefined,
    });
  } catch (error: unknown) {
    // The marker already refuses them; only their rows outlive this.
    log.warn(
      `Unable to destroy the stored sessions of Basic user ${sanitizeLogParam(provider.user)} (${getErrorMessage(error)})`,
    );
  }
  recordAudit(
    'info',
    `reason=password-changed; user=${sanitizeLogParam(provider.user)}; sessions=${destroyed}`,
    undefined,
  );
  try {
    setCredentialFingerprint(subjectId, fingerprint);
  } catch (error: unknown) {
    log.error(
      `Unable to record the new password fingerprint of Basic user ${sanitizeLogParam(provider.user)} (${getErrorMessage(error)})`,
    );
  }
  log.info(
    `Password hash of Basic user ${sanitizeLogParam(provider.user)} changed; its sessions were ended`,
  );
}

/**
 * End the sessions of every configured Basic user whose password hash differs
 * from the one recorded at the last start, and record the current hashes. The
 * revocation markers are written before this returns its promise; only the
 * deletion of stored rows is awaited. Accounts that are no longer configured
 * keep their fingerprint, so re-adding one with a different hash still revokes.
 */
export async function reconcileBasicCredentialFingerprints(
  sessionStore: SessionStoreLike,
): Promise<void> {
  const jobs = listConfiguredBasicProviders().map((provider) =>
    reconcileProvider(provider, sessionStore),
  );
  await Promise.all(jobs);
}

/**
 * POST /auth/sessions/revoke-others: keep the caller signed in and end every
 * other session of the same person. Session-only.
 */
export async function revokeOtherSessions(req: AuthRequest, res: Response): Promise<void> {
  const principal = getPrincipal(req);
  if (principal === undefined || principal.kind === 'anonymous') {
    sendErrorResponse(res, 400, 'There is no signed-in session to keep');
    return;
  }
  if (principal.kind !== 'session' || principal.identity === undefined) {
    sendErrorResponse(res, 403, 'Signing out other sessions requires a signed-in session');
    return;
  }
  const { identity, username } = principal;
  const sessionStore = req.sessionStore;
  if (sessionStore === undefined) {
    sendErrorResponse(res, 500, 'Unable to sign out other sessions');
    return;
  }

  let revoked = 0;
  let markerWritten = false;
  try {
    if (identity.type === 'oidc') {
      revoked = await destroyOtherOidcSessions({
        username,
        identityId: identity.identityId,
        providerId: identity.providerId,
        sessionStore,
        currentSessionId: req.sessionID,
      });
    } else {
      const issuedAt = Date.now();
      revokeSessionsIssuedBefore(identity.subjectId, username, issuedAt);
      markerWritten = true;
      // Counted here, before the concurrent-session limiter inside the replace
      // can treat the now-stale sessions as its own and destroy them unseen.
      try {
        revoked = await destroyOtherSubjectSessions({
          subjectId: identity.subjectId,
          username,
          sessionStore,
          currentSessionId: req.sessionID,
        });
      } catch (error: unknown) {
        // The marker already refuses them; only their rows outlive this.
        log.warn(`Unable to destroy the other sessions (${getErrorMessage(error)})`);
      }
      const replaced = await replaceSessionAfterFactorChange(
        req,
        {
          kind: 'basic',
          username,
          identity: {
            subjectId: identity.subjectId,
            providerId: identity.providerId,
            assurance: identity.assurance,
            factorVersion: identity.factorVersion,
            issuedAt,
          },
        },
        (count) => {
          revoked += count;
        },
      );
      if (!replaced) {
        // The marker is written, so every session of the user is already ended,
        // the caller's included. That is a revocation and it is recorded.
        recordAudit(
          'info',
          `reason=user-request; user=${sanitizeLogParam(username)}; sessions=${revoked}; current-session-not-kept`,
          username,
        );
        sendErrorResponse(res, 500, 'Unable to refresh the current session; sign in again');
        return;
      }
    }
  } catch (error: unknown) {
    log.warn(`Unable to sign out other sessions (${getErrorMessage(error)})`);
    // Whatever was ended before the failure is still ended, so it is recorded.
    const destroyed = (error as { destroyed?: unknown }).destroyed;
    const partial = revoked + (typeof destroyed === 'number' ? destroyed : 0);
    if (markerWritten || partial > 0) {
      recordAudit(
        'info',
        `reason=user-request; user=${sanitizeLogParam(username)}; sessions=${partial}; incomplete`,
        username,
      );
    }
    sendErrorResponse(res, 500, 'Unable to sign out other sessions');
    return;
  }

  recordAudit(
    'success',
    `reason=user-request; user=${sanitizeLogParam(username)}; sessions=${revoked}`,
    username,
  );
  res.set('Cache-Control', 'no-store');
  res.status(200).json({ revoked });
}
