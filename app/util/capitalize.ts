/**
 * Upper-case the first character and lower-case the rest, e.g. `docker` ->
 * `Docker`, `DOCKERCOMPOSE` -> `Dockercompose`. Replaces the abandoned
 * `capitalize` package with the single behaviour drydock used from it.
 */
export function capitalize(value: string): string {
  const lowered = value.toLowerCase();
  return lowered.charAt(0).toUpperCase() + lowered.substring(1);
}
