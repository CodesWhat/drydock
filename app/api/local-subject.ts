import { createHash } from 'node:crypto';

/**
 * The opaque, immutable subject for one Basic provider and its exact username.
 *
 * Kept apart from `totp-identity.ts`, which re-exports it, so the role check
 * can recompute a subject without importing the factor store.
 */
export function deriveSubjectId(providerId: string, username: string): string {
  // An identifier derived from a public provider id and username, not a stored
  // password hash. Lookups need it deterministic and unsalted.
  // codeql[js/insufficient-password-hash]
  return createHash('sha256').update(`${providerId}\0${username}`, 'utf8').digest('hex');
}
