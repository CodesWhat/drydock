export const SECURITY_GATE_LABEL = 'dd.security.gate';

/**
 * The gate mode a `dd.security.gate` label value asks for, or undefined for a
 * value that isn't `on` or `off` (case and surrounding spaces ignored).
 */
export function parseGateMode(raw: unknown): 'on' | 'off' | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const normalised = raw.trim().toLowerCase();
  return normalised === 'on' || normalised === 'off' ? normalised : undefined;
}

/**
 * True for the one label that relaxes the security gate. A `dd.security.gate=off`
 * can be baked into an image, so it needs the same provenance check as a hook
 * label before a recreate carries it onto the new container.
 */
export function isGateOffLabel(key: string, value: unknown): boolean {
  return key === SECURITY_GATE_LABEL && parseGateMode(value) === 'off';
}
