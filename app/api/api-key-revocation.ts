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
 *
 * It also owns the ownership questions, since "which keys did this person
 * mint" is the same walk whether it gates a list or a demotion.
 */

import log from '../log/index.js';
import {
  type ApiKeyRecord,
  type ApiKeyRevocationResult,
  clearPendingRevocationAudit,
  listApiKeys,
  listPendingRevocationAudits,
  revokeApiKey,
} from '../store/api-key.js';
import { findOidcIdentityByUsername } from '../store/oidc-identity.js';
import { userOwner } from '../store/oidc-subject-key.js';
import { getErrorMessage } from '../util/error.js';
import { recordApiKeyRevokedAuditEvent } from './api-key-audit.js';
import {
  type AuthenticatedPrincipal,
  getPrincipalIdentityId,
  isOidcPrincipal,
} from './principal.js';
import { hasRoleScope, type Role } from './roles.js';
import type { ApiScope } from './route-scopes.js';
import { closeStreamsForRevokedApiKeys } from './session-streams.js';
import { closeSseClientsForRevokedApiKeys } from './sse.js';

/**
 * Who a person's keys belong to. A local user is their username; an OIDC user
 * whose login linked an identity is that identity, so a rename at the IdP keeps
 * their keys and a username handed to another subject inherits none.
 */
export interface KeyOwner {
  username: string;
  identityId?: string;
}

/**
 * The owner of the keys a principal mints and may manage. Every ownership
 * question goes through this, so none of them compares a bare username.
 *
 * A principal that carries a linked identity is owned by it. An OIDC login that
 * predates identities carries none, so it resolves the identity currently
 * holding its name, the way its preferences do, and only a name nobody holds
 * stays a username.
 * @param principal - the request's principal
 */
export function keyOwnerOf(principal: AuthenticatedPrincipal | undefined): KeyOwner {
  const username = principal?.username ?? 'unknown';
  const carried = getPrincipalIdentityId(principal);
  if (carried !== undefined) {
    return { username, identityId: carried };
  }
  if (isOidcPrincipal(principal)) {
    const holder = findOidcIdentityByUsername(username);
    if (holder !== undefined) {
      return { username, identityId: holder.id };
    }
  }
  return { username };
}

/**
 * `createdBy` as the store writes it for a key a person minted from a session.
 * @param username - the session's username
 * @param identityId - the linked OIDC identity, when there is one
 */
export function creatorOfSessionKey(username: string, identityId?: string): string {
  return userOwner(username, identityId);
}

/**
 * The key at the top of a key's minting chain, or null when the chain is
 * broken (a parent that no longer exists) or loops. The walk is bounded by a
 * visited set because the chain is read back off disk, and an unbounded walk
 * over a corrupted one would hang the request.
 * @param record - the key to start from
 * @param byId - every key, indexed
 */
function findRootKey(
  record: ApiKeyRecord,
  byId: ReadonlyMap<string, ApiKeyRecord>,
): ApiKeyRecord | null {
  const visited = new Set<string>([record.keyId]);
  let current = record;
  while (current.parentKeyId !== null) {
    const parent = byId.get(current.parentKeyId);
    if (parent === undefined || visited.has(parent.keyId)) {
      return null;
    }
    visited.add(parent.keyId);
    current = parent;
  }
  return current;
}

/**
 * Index keys by id, for the ownership walk.
 * @param records
 */
export function indexKeys(records: readonly ApiKeyRecord[]): Map<string, ApiKeyRecord> {
  return new Map(records.map((record) => [record.keyId, record]));
}

/**
 * Was this key minted by `owner`, or by a key that traces back to a key
 * `owner` minted? A broken chain is not owned: fail closed.
 * @param record - the key in question
 * @param byId - every key, indexed
 * @param owner - who the caller is, from {@link keyOwnerOf}
 */
export function isOwnedByUser(
  record: ApiKeyRecord,
  byId: ReadonlyMap<string, ApiKeyRecord>,
  owner: KeyOwner,
): boolean {
  return (
    findRootKey(record, byId)?.createdBy === creatorOfSessionKey(owner.username, owner.identityId)
  );
}

/**
 * Store one `api-key-revoked` audit event, then clear the pending record that
 * owes it. The record goes only after the insert succeeds, so a failure at any
 * point leaves it behind to be replayed rather than dropping the audit.
 * @param replayedRevokedAt - set when replaying, so the row says when the keys
 *   were actually revoked
 */
function storePendingAudit(
  pendingId: number,
  keyId: string,
  revokedBy: string,
  revokedKeyIds: readonly string[],
  replayedRevokedAt?: string,
): void {
  if (replayedRevokedAt === undefined) {
    recordApiKeyRevokedAuditEvent(keyId, revokedBy, revokedKeyIds);
  } else {
    recordApiKeyRevokedAuditEvent(keyId, revokedBy, revokedKeyIds, replayedRevokedAt);
  }
  clearPendingRevocationAudit(pendingId);
}

/**
 * Write the audit events earlier revocations recorded but never stored. A key
 * that is already revoked is skipped by every revocation walk, so without this
 * a retry would succeed and the audit row would never exist.
 *
 * Runs before a new revocation records its own, so it never sees that one. A
 * failure leaves its record in place for the next run and is returned, not
 * thrown: it must not stop the revocation that triggered the replay.
 */
function replayPendingRevocationAudits(): unknown[] {
  const errors: unknown[] = [];
  for (const pending of listPendingRevocationAudits()) {
    try {
      storePendingAudit(
        pending.id,
        pending.keyId,
        pending.revokedBy,
        pending.revokedKeyIds,
        pending.revokedAt,
      );
    } catch (error: unknown) {
      errors.push(error);
    }
  }
  return errors;
}

/**
 * Revoke and cut the streams, then audit. The audit goes last and its failure
 * is returned instead of thrown, so a failing audit insert never leaves a
 * dead key's streams open or stops the caller revoking the next key. The
 * revocation already recorded the audit it owes, so a failure here is replayed
 * by the next revocation.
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
    storePendingAudit(result.pendingAuditId, keyId, revokedBy, result.revokedKeyIds);
  } catch (auditError: unknown) {
    return { result, auditError };
  }
  return { result };
}

/**
 * Log every audit failure and throw them: the one error as it is, several as an
 * AggregateError. Nothing is thrown for an empty list.
 */
function throwAuditErrors(errors: unknown[], summary: string): void {
  if (errors.length === 0) {
    return;
  }
  const logger = log.child({ component: 'api-key-revocation' });
  for (const error of errors) {
    logger.error(`Could not record the API key revocation audit event: ${getErrorMessage(error)}`);
  }
  if (errors.length === 1) {
    throw errors[0];
  }
  throw new AggregateError(errors, summary);
}

/**
 * Revoke a key and its descendants, record it, and cut their streams.
 * Returns null when no such key exists. The revocation and the stream cut
 * stand even when the audit insert fails; that failure is thrown afterwards,
 * and the audit is replayed by the next revocation.
 * @param keyId
 * @param revokedBy - `user:<name>` or `api-key:<id>`
 */
export function revokeApiKeyCascade(
  keyId: string,
  revokedBy: string,
): ApiKeyRevocationResult | null {
  const errors = replayPendingRevocationAudits();
  const { result, auditError } = revokeAndAudit(keyId, revokedBy);
  if (auditError !== undefined) {
    errors.push(auditError);
  }
  throwAuditErrors(
    errors,
    `Revoked API key ${keyId}, but ${errors.length} revocation audit events could not be recorded`,
  );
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
 * Audits an earlier call failed to write are replayed first, so a retry of a
 * change whose audit insert failed (its keys are already revoked and skipped
 * below) still writes the row it owes.
 * @returns every key id revoked, descendants included
 */
export function revokeKeysBeyondRole(
  username: string,
  role: Role | null,
  revokedBy: string,
): string[] {
  const creator = creatorOfSessionKey(username).toLowerCase();
  const revoked: string[] = [];
  const auditErrors = replayPendingRevocationAudits();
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
