/**
 * Revoking API keys and everything that hangs off them.
 *
 * One place does the whole job so the callers (the key management API, and the
 * two user changes that strip a person's keys) cannot disagree about what a
 * revocation involves: the store cascade, the audit row, and closing the
 * streams the dead keys had open. An SSE stream authenticates once and then
 * stays open, so revocation has to reach the connections as well as the store.
 * The whole cascade goes over, because a child's stream is just as dead as the
 * parent's.
 */

import log from '../log/index.js';
import { type ApiKeyRevocationResult, listApiKeys, revokeApiKey } from '../store/api-key.js';
import { getErrorMessage } from '../util/error.js';
import { recordApiKeyRevokedAuditEvent } from './api-key-audit.js';
import { hasRoleScope, type Role } from './roles.js';
import type { ApiScope } from './route-scopes.js';
import { closeStreamsForRevokedApiKeys } from './session-streams.js';
import { closeSseClientsForRevokedApiKeys } from './sse.js';

/**
 * `createdBy` as the store writes it for a key a person minted from a session.
 * @param username - the session's username
 */
function creatorOfSessionKey(username: string): string {
  return `user:${username.trim()}`;
}

/**
 * Revoke and cut the streams, then audit. The audit goes last and its failure
 * is returned instead of thrown, so a failing audit insert never leaves a
 * dead key's streams open or stops the caller revoking the next key.
 */
function revokeAndAudit(
  keyId: string,
  revokedBy: string,
): { result: ApiKeyRevocationResult | null; auditError?: unknown } {
  const result = revokeApiKey(keyId, { revokedBy });
  if (result === null) {
    return { result: null };
  }
  closeSseClientsForRevokedApiKeys(result.revokedKeyIds);
  closeStreamsForRevokedApiKeys(result.revokedKeyIds);
  try {
    recordApiKeyRevokedAuditEvent(keyId, revokedBy, result.revokedKeyIds);
  } catch (auditError: unknown) {
    return { result, auditError };
  }
  return { result };
}

/**
 * Revoke a key and its descendants, record it, and cut their streams.
 * Returns null when no such key exists. The revocation and the stream cut
 * stand even when the audit insert fails; that failure is thrown afterwards.
 * @param keyId
 * @param revokedBy - `user:<name>` or `api-key:<id>`
 */
export function revokeApiKeyCascade(
  keyId: string,
  revokedBy: string,
): ApiKeyRevocationResult | null {
  const { result, auditError } = revokeAndAudit(keyId, revokedBy);
  if (auditError !== undefined) {
    throw auditError;
  }
  return result;
}

/**
 * Revoke the live keys a person minted that their role no longer covers.
 *
 * Only root keys are walked: a descendant holds a subset of its parent's
 * scopes, so it falls with the parent or stays inside what the role covers.
 * A key stays when every scope it holds is still one the role holds, so
 * lowering an operator to viewer keeps a read-only key and ends the rest.
 * A null role is a person who can no longer sign in at all (disabled or
 * deleted), and loses every key.
 *
 * Matched on the creator name case-insensitively, because over-revoking is the
 * safe side of a name collision.
 * @param username - the person whose keys to review
 * @param role - the role they now hold, or null when the account is gone
 * @param revokedBy - who is making the change, as `user:<name>`
 * Every matching key is revoked and its streams closed before an audit
 * failure surfaces: the failures are logged and thrown together at the end.
 * @returns every key id revoked, descendants included
 */
export function revokeKeysBeyondRole(
  username: string,
  role: Role | null,
  revokedBy: string,
): string[] {
  const creator = creatorOfSessionKey(username).toLowerCase();
  const revoked: string[] = [];
  const auditErrors: unknown[] = [];
  for (const record of listApiKeys()) {
    if (record.revokedAt !== null || record.parentKeyId !== null) {
      continue;
    }
    if (record.createdBy.toLowerCase() !== creator) {
      continue;
    }
    const stillCovered =
      role !== null && record.scopes.every((scope) => hasRoleScope(role, scope as ApiScope));
    if (stillCovered) {
      continue;
    }
    const { result, auditError } = revokeAndAudit(record.keyId, revokedBy);
    if (result !== null) {
      revoked.push(...result.revokedKeyIds);
    }
    if (auditError !== undefined) {
      auditErrors.push(auditError);
    }
  }
  if (auditErrors.length > 0) {
    const logger = log.child({ component: 'api-key-revocation' });
    for (const error of auditErrors) {
      logger.error(
        `Could not record the API key revocation audit event: ${getErrorMessage(error)}`,
      );
    }
    throw new AggregateError(
      auditErrors,
      `Revoked ${revoked.length} API key(s) for ${username}, but ${auditErrors.length} revocation audit event(s) could not be recorded`,
    );
  }
  return revoked;
}
