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
