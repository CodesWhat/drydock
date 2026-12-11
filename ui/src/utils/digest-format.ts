/**
 * Short-form display helpers for image digest strings.
 */

const SHA256_PREFIX = 'sha256:';
const SHORT_HEX_LENGTH = 12;

/**
 * Return a compact representation of a digest string for display.
 *
 * - `sha256:<hex>` → `sha256:<first-12-hex>…`  (if hex ≥ 12 chars)
 * - `<hex>` (no prefix) → `<first-12-hex>…`     (if hex ≥ 12 chars)
 * - Anything shorter than 12 chars after the prefix → returned unchanged.
 */
export function formatShortDigest(digest: string): string {
  let hex = digest;
  let prefix = '';

  if (digest.startsWith(SHA256_PREFIX)) {
    hex = digest.slice(SHA256_PREFIX.length);
    prefix = SHA256_PREFIX;
  }

  if (hex.length <= SHORT_HEX_LENGTH) {
    return digest;
  }

  return `${prefix}${hex.slice(0, SHORT_HEX_LENGTH)}…`;
}

const INLINE_HEX_LENGTH = 7;

/** Prefix-less 7-hex form of a digest, small enough to sit inline in a list row or card. */
export function formatInlineDigest(digest: string): string {
  const hex = digest.startsWith(SHA256_PREFIX) ? digest.slice(SHA256_PREFIX.length) : digest;
  return hex.slice(0, INLINE_HEX_LENGTH);
}

export interface DigestDelta {
  from: string;
  to: string;
  fromFull: string;
  toFull: string;
}

/**
 * Digest change for a digest-only update, or null for any other update. The short forms are
 * prefix-less on purpose: the Version column's #356/#370 guard forbids a visible `sha256:` there,
 * so this feeds the update-state cell instead.
 */
export function getDigestDelta(container: {
  updateKind?: string | null;
  currentDigest?: string | null;
  newDigest?: string | null;
}): DigestDelta | null {
  const { updateKind, currentDigest, newDigest } = container;
  if (updateKind !== 'digest' || !currentDigest || !newDigest) return null;
  return {
    from: formatInlineDigest(currentDigest),
    to: formatInlineDigest(newDigest),
    fromFull: currentDigest,
    toFull: newDigest,
  };
}
