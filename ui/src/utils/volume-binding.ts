/**
 * A container's volumes arrive as `source:destination[:ro]` strings. A named
 * volume has a source that is a volume name; a bind mount has a host path as
 * its source, which starts with a slash (or a drive letter on Windows, whose
 * path continues with a backslash instead of the slash a destination needs).
 */
const NAMED_VOLUME_BINDING = /^([a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}):(\/[^:]*)(?::(?:ro|rw))?$/;

/** The volume name behind a `source:destination[:ro]` string, or undefined for a bind mount. */
export function getNamedVolume(binding: string): string | undefined {
  return NAMED_VOLUME_BINDING.exec(binding)?.[1];
}
