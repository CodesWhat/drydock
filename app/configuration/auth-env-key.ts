/**
 * Whether an environment variable configures a login provider. Two groups share
 * the `DD_AUTH_` prefix without being one: `DD_AUTH_TOTP_*` (the TOTP key ring
 * and its settings) and `DD_AUTH_ANONYMOUS_CONFIRM` (the alias of
 * `DD_ANONYMOUS_AUTH_CONFIRM`, read by the Anonymous provider itself).
 */
export function isAuthenticationProviderEnvKey(key: string): boolean {
  const upperKey = key.toUpperCase();
  return (
    upperKey.startsWith('DD_AUTH_') &&
    !upperKey.startsWith('DD_AUTH_TOTP_') &&
    upperKey !== 'DD_AUTH_ANONYMOUS_CONFIRM'
  );
}
