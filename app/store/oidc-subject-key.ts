/**
 * The key per-user state of a linked OIDC identity is filed under: `oidc:<id>`.
 *
 * Kept free of imports so the request path (rate limits, session grouping) can
 * name an identity without loading the store behind it. The colon keeps the key
 * out of the username alphabet the local-user store accepts, so a local account
 * can never be named into another person's key.
 */
const SUBJECT_KEY_PREFIX = 'oidc:';

/**
 * @param identityId the `oidc_identities.id` the login linked
 */
export function oidcSubjectKey(identityId: string): string {
  return `${SUBJECT_KEY_PREFIX}${identityId}`;
}

/**
 * The `createdBy` owner of a key a person minted from a session: `user:<name>`
 * for a local user, `user:oidc:<id>` for an OIDC user whose login linked an
 * identity. The one place that spells it, so minting, the own-chain checks and
 * the lazy link cannot disagree.
 * @param username the session's username; only the owner when no identity is linked
 * @param identityId the `oidc_identities.id` the login linked, when there is one
 */
export function userOwner(username: string, identityId?: string): string {
  return identityId === undefined
    ? `user:${username.trim()}`
    : `user:${oidcSubjectKey(identityId)}`;
}
