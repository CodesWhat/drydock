/**
 * Parsing of the `Authorization: Basic` request header.
 *
 * Replaces passport-http's BasicStrategy and keeps one of its quirks: the
 * token-count check runs before the scheme check, so a one-token header such
 * as `Authorization: Bearer` is a 400 even though it is not Basic at all.
 *
 * The decoded credential is split on the first colon only (RFC 7617), so a
 * password may contain colons. A username cannot, since the first colon ends it.
 */

const BASIC_SCHEME_PATTERN = /^basic$/i;
const MALFORMED_AUTHORIZATION_STATUS = 400;
const CREDENTIAL_FIELD_COUNT = 2;
const CREDENTIAL_SEPARATOR = ':';

interface BasicCredentials {
  readonly userid: string;
  readonly password: string;
}

export type BasicAuthorization =
  /** No Basic credential was presented. Nothing to do; let the chain continue. */
  | { readonly outcome: 'absent' }
  /** A Basic credential was presented but the header is syntactically broken. */
  | { readonly outcome: 'malformed' }
  | ({ readonly outcome: 'credentials' } & BasicCredentials);

const ABSENT: BasicAuthorization = { outcome: 'absent' };
const MALFORMED: BasicAuthorization = { outcome: 'malformed' };

/**
 * Whether the header names the Basic scheme in a form the parser would act on
 * (at least two space-separated tokens, the first exactly `basic`). The login
 * lockout asks this instead of keeping its own idea of the scheme, so it can
 * never disagree with what actually authenticates.
 */
export function isBasicAuthorizationHeader(header: unknown): boolean {
  if (typeof header !== 'string') {
    return false;
  }
  const parts = header.split(' ');
  return parts.length >= CREDENTIAL_FIELD_COUNT && BASIC_SCHEME_PATTERN.test(parts[0]);
}

export function parseBasicAuthorization(header: unknown): BasicAuthorization {
  if (typeof header !== 'string' || header === '') {
    return ABSENT;
  }

  const parts = header.split(' ');
  if (parts.length < CREDENTIAL_FIELD_COUNT) {
    return MALFORMED;
  }

  if (!BASIC_SCHEME_PATTERN.test(parts[0])) {
    return ABSENT;
  }

  const decoded = Buffer.from(parts[1], 'base64').toString();
  const separatorIndex = decoded.indexOf(CREDENTIAL_SEPARATOR);
  if (separatorIndex === -1) {
    return MALFORMED;
  }

  const userid = decoded.slice(0, separatorIndex);
  const password = decoded.slice(separatorIndex + 1);
  if (!userid || !password) {
    return ABSENT;
  }

  return { outcome: 'credentials', userid, password };
}

/**
 * The status the authenticator chain should reject with when nothing
 * authenticated. Only a syntactically broken Basic header names one; anything
 * else leaves the chain on its 401 default.
 */
export function getBasicAuthorizationFailureStatus(header: unknown): number | undefined {
  return parseBasicAuthorization(header).outcome === 'malformed'
    ? MALFORMED_AUTHORIZATION_STATUS
    : undefined;
}
