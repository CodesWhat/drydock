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

import { type ApiKeyRevocationResult, listApiKeys, revokeApiKey } from '../store/api-key.js';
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
 * Revoke a key and its descendants, record it, and cut their streams.
 * Returns null when no such key exists.
 * @param keyId
 * @param revokedBy - `user:<name>` or `api-key:<id>`
 */
export function revokeApiKeyCascade(
  keyId: string,
  revokedBy: string,
): ApiKeyRevocationResult | null {
  const result = revokeApiKey(keyId, { revokedBy });
  if (result === null) {
    return null;
  }
  recordApiKeyRevokedAuditEvent(keyId, revokedBy, result.revokedKeyIds);
  closeSseClientsForRevokedApiKeys(result.revokedKeyIds);
  closeStreamsForRevokedApiKeys(result.revokedKeyIds);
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
 * @returns every key id revoked, descendants included
 */
export function revokeKeysBeyondRole(
  username: string,
  role: Role | null,
  revokedBy: string,
): string[] {
  const creator = creatorOfSessionKey(username).toLowerCase();
  const revoked: string[] = [];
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
    const result = revokeApiKeyCascade(record.keyId, revokedBy);
    if (result !== null) {
      revoked.push(...result.revokedKeyIds);
    }
  }
  return revoked;
}
