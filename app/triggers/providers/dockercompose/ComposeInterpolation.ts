/**
 * Placeholder that stands in for an escaped `$$` (a literal dollar sign) while
 * a compose value is scanned for interpolations.
 */
export const COMPOSE_ESCAPED_DOLLAR = '\u0000';

/**
 * Names of the variables a compose value interpolates. An escaped
 * `$$` is a literal dollar sign, not an interpolation, so it is masked first.
 * Covers `$VAR`, `${VAR}`, `${VAR:-default}` and `${VAR?err}`.
 */
export function getComposeInterpolationVariables(value: unknown): string[] {
  if (typeof value !== 'string') {
    return [];
  }
  const names = new Set<string>();
  const withoutEscapes = value.replaceAll('$$', COMPOSE_ESCAPED_DOLLAR);
  for (const match of withoutEscapes.matchAll(
    /\$(?:\{([_a-zA-Z][_a-zA-Z0-9]*)[^}]*\}|([_a-zA-Z][_a-zA-Z0-9]*))/g,
  )) {
    names.add((match[1] ?? match[2]) as string);
  }
  return [...names];
}
