import fs from 'node:fs';
import path from 'node:path';
import { RE2JS } from 're2js';

export const COSIGN_LABEL = 'dd.security.cosign';
export const COSIGN_IDENTITY_LABEL = `${COSIGN_LABEL}.identity`;
export const COSIGN_IDENTITY_REGEXP_LABEL = `${COSIGN_LABEL}.identity-regexp`;
export const COSIGN_ISSUER_LABEL = `${COSIGN_LABEL}.issuer`;
export const COSIGN_ISSUER_REGEXP_LABEL = `${COSIGN_LABEL}.issuer-regexp`;
export const COSIGN_KEY_LABEL = `${COSIGN_LABEL}.key`;

const COSIGN_TRUST_LABELS = [
  COSIGN_IDENTITY_LABEL,
  COSIGN_IDENTITY_REGEXP_LABEL,
  COSIGN_ISSUER_LABEL,
  COSIGN_ISSUER_REGEXP_LABEL,
  COSIGN_KEY_LABEL,
] as const;

const MAX_LABEL_VALUE_LENGTH = 1024;
// Same ceiling the cosign worker applies when it takes a key by value.
const MAX_KEY_BYTES = 64 * 1024;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

export type CosignTrustMaterial = {
  key: string;
  identity: string;
  identityRegexp: string;
  issuer: string;
  issuerRegexp: string;
};

export type CosignPolicyDecision =
  | { action: 'verify'; material: CosignTrustMaterial; warnings: string[] }
  | {
      action: 'skip';
      reason: 'label-off' | 'unconfigured-skip' | 'unconfigured-warn';
      details: string;
      warnings: string[];
    }
  | { action: 'error'; error: string; warnings: string[] };

export type CosignPolicySettings = {
  identityRegexp: string;
  issuerRegexp: string;
  unconfigured: 'verify' | 'warn' | 'skip';
  keysDir: string;
};

export type ResolveCosignPolicyParams = {
  containerName: string;
  containerLabels?: Record<string, string> | undefined;
  readImageLabels: () => Promise<Record<string, string> | undefined>;
  global: { key: string; identity: string; issuer: string };
  policy: CosignPolicySettings;
};

/** True for the bare `dd.security.cosign` label and every `dd.security.cosign.*` child. */
export function isCosignLabelKey(key: string): boolean {
  return key === COSIGN_LABEL || key.startsWith(`${COSIGN_LABEL}.`);
}

/** True when the container carries any `dd.security.cosign*` label. */
export function hasCosignLabels(labels: Record<string, string> | undefined): boolean {
  return labels !== undefined && labels !== null && Object.keys(labels).some(isCosignLabelKey);
}

function fail(error: string, warnings: string[]): CosignPolicyDecision {
  return { action: 'error', error, warnings };
}

/**
 * Keep only the cosign labels the operator set. Docker merges an image's
 * baked-in labels into every container, so a publisher could otherwise ship
 * its own trust policy; a label is trusted only when the image it came from
 * doesn't carry the same value.
 */
async function readTrustedLabels(
  params: ResolveCosignPolicyParams,
  warnings: string[],
): Promise<{ trusted: Record<string, string>; unattributable: Record<string, string> }> {
  const labels = params.containerLabels ?? {};
  const cosignKeys = Object.keys(labels).filter(isCosignLabelKey);
  if (cosignKeys.length === 0) {
    return { trusted: {}, unattributable: {} };
  }

  let imageLabels: Record<string, string> | undefined;
  try {
    imageLabels = await params.readImageLabels();
  } catch {
    imageLabels = undefined;
  }
  if (imageLabels === undefined || imageLabels === null) {
    warnings.push(
      `Ignoring ${COSIGN_LABEL}* labels on container ${params.containerName}: the image it was created from could not be inspected, so it could not be established that the labels are yours. Set them with DD_SECURITY_COSIGN_* globals instead.`,
    );
    const unattributable: Record<string, string> = {};
    for (const key of cosignKeys) {
      unattributable[key] = String(labels[key]);
    }
    return { trusted: {}, unattributable };
  }

  const trusted: Record<string, string> = {};
  for (const key of cosignKeys) {
    const value = labels[key];
    if (Object.hasOwn(imageLabels, key) && imageLabels[key] === value) {
      warnings.push(
        `Ignoring ${key} on container ${params.containerName}: it comes from the image, not the container.`,
      );
      continue;
    }
    trusted[key] = String(value);
  }
  return { trusted, unattributable: {} };
}

function getLabelValue(labels: Record<string, string>, key: string): string {
  return (labels[key] ?? '').trim();
}

export function findCosignTrustLabel(labels: Record<string, string>) {
  return COSIGN_TRUST_LABELS.find((key) => getLabelValue(labels, key) !== '');
}

function validateLabelValue(key: string, value: string): string | undefined {
  if (value.length > MAX_LABEL_VALUE_LENGTH) {
    return `${key} is longer than ${MAX_LABEL_VALUE_LENGTH} characters`;
  }
  if (CONTROL_CHARACTERS.test(value)) {
    return `${key} contains control characters`;
  }
  return undefined;
}

function checkRegexp(key: string, value: string): string | undefined {
  try {
    RE2JS.compile(value);
    return undefined;
  } catch {
    return `${key} is not a valid regular expression`;
  }
}

async function resolveKeyLabel(
  value: string,
  keysDir: string,
): Promise<{ key: string } | { error: string }> {
  if (!keysDir) {
    return {
      error: `${COSIGN_KEY_LABEL} requires DD_SECURITY_COSIGN_KEYSDIR to be set`,
    };
  }
  if (path.isAbsolute(value) || value.includes('\\') || value.split('/').includes('..')) {
    return {
      error: `${COSIGN_KEY_LABEL} must be a relative path inside DD_SECURITY_COSIGN_KEYSDIR without ".." segments`,
    };
  }
  try {
    const realKeysDir = await fs.promises.realpath(keysDir);
    const realKey = await fs.promises.realpath(path.resolve(keysDir, value));
    if (!realKey.startsWith(`${realKeysDir}${path.sep}`)) {
      return { error: `${COSIGN_KEY_LABEL} must stay inside DD_SECURITY_COSIGN_KEYSDIR` };
    }
    const stats = await fs.promises.stat(realKey);
    if (!stats.isFile()) {
      return { error: `${COSIGN_KEY_LABEL} must reference a regular file` };
    }
    if (stats.size > MAX_KEY_BYTES) {
      return { error: `${COSIGN_KEY_LABEL} file is larger than ${MAX_KEY_BYTES} bytes` };
    }
    return { key: realKey };
  } catch {
    return {
      error: `${COSIGN_KEY_LABEL} does not reference an existing file inside DD_SECURITY_COSIGN_KEYSDIR`,
    };
  }
}

function hasTrustMaterial(material: CosignTrustMaterial): boolean {
  return Boolean(
    material.key ||
      material.identity ||
      material.identityRegexp ||
      material.issuer ||
      material.issuerRegexp,
  );
}

function applyUnconfiguredPolicy(
  material: CosignTrustMaterial,
  policy: CosignPolicySettings,
  warnings: string[],
): CosignPolicyDecision {
  if (hasTrustMaterial(material) || policy.unconfigured === 'verify') {
    return { action: 'verify', material, warnings };
  }
  const reason = policy.unconfigured === 'warn' ? 'unconfigured-warn' : 'unconfigured-skip';
  return {
    action: 'skip',
    reason,
    details: `DD_SECURITY_COSIGN_UNCONFIGURED=${policy.unconfigured}: no cosign key, identity or issuer is configured for this container`,
    warnings,
  };
}

/**
 * Decide how (or whether) to verify one container's image signature, from the
 * operator's `dd.security.cosign*` labels layered over the global settings.
 * Anything invalid fails closed rather than falling back to a looser policy.
 */
export async function resolveCosignPolicy(
  params: ResolveCosignPolicyParams,
): Promise<CosignPolicyDecision> {
  const warnings: string[] = [];
  const { trusted: labels, unattributable } = await readTrustedLabels(params, warnings);

  // Labels that couldn't be attributed are dropped, but dropping a trust label
  // must never loosen the policy: the operator asked for a specific identity,
  // issuer or key, so refuse rather than fall back to the global or unconfigured
  // behaviour. A lone dd.security.cosign=off is ignored, which is the stricter outcome.
  const discardedTrustLabel = findCosignTrustLabel(unattributable);
  if (discardedTrustLabel) {
    return fail(
      `${COSIGN_LABEL}* labels could not be attributed because the image could not be inspected`,
      warnings,
    );
  }

  const offValue = getLabelValue(labels, COSIGN_LABEL);
  if (offValue.toLowerCase() === 'off') {
    return {
      action: 'skip',
      reason: 'label-off',
      details: `${COSIGN_LABEL}=off is set on the container`,
      warnings,
    };
  }
  if (offValue !== '') {
    warnings.push(
      `Ignoring ${COSIGN_LABEL}=${JSON.stringify(offValue.slice(0, 64))} on container ${params.containerName}: only "off" is recognised.`,
    );
  }

  const values: Record<string, string> = {};
  for (const key of COSIGN_TRUST_LABELS) {
    values[key] = getLabelValue(labels, key);
  }
  for (const key of COSIGN_TRUST_LABELS) {
    const invalid = validateLabelValue(key, values[key]);
    if (invalid) {
      return fail(invalid, warnings);
    }
  }
  if (values[COSIGN_IDENTITY_LABEL] && values[COSIGN_IDENTITY_REGEXP_LABEL]) {
    return fail(
      `${COSIGN_IDENTITY_LABEL} and ${COSIGN_IDENTITY_REGEXP_LABEL} cannot both be set`,
      warnings,
    );
  }
  if (values[COSIGN_ISSUER_LABEL] && values[COSIGN_ISSUER_REGEXP_LABEL]) {
    return fail(
      `${COSIGN_ISSUER_LABEL} and ${COSIGN_ISSUER_REGEXP_LABEL} cannot both be set`,
      warnings,
    );
  }
  if (
    values[COSIGN_KEY_LABEL] &&
    (values[COSIGN_IDENTITY_LABEL] ||
      values[COSIGN_IDENTITY_REGEXP_LABEL] ||
      values[COSIGN_ISSUER_LABEL] ||
      values[COSIGN_ISSUER_REGEXP_LABEL])
  ) {
    return fail(
      `${COSIGN_KEY_LABEL} cannot be combined with an identity or issuer label`,
      warnings,
    );
  }
  for (const key of [COSIGN_IDENTITY_REGEXP_LABEL, COSIGN_ISSUER_REGEXP_LABEL]) {
    if (values[key]) {
      const invalid = checkRegexp(key, values[key]);
      if (invalid) {
        return fail(invalid, warnings);
      }
    }
  }

  const { global, policy } = params;
  let material: CosignTrustMaterial;

  if (values[COSIGN_KEY_LABEL]) {
    const resolved = await resolveKeyLabel(values[COSIGN_KEY_LABEL], policy.keysDir);
    if ('error' in resolved) {
      return fail(resolved.error, warnings);
    }
    material = {
      key: resolved.key,
      identity: '',
      identityRegexp: '',
      issuer: '',
      issuerRegexp: '',
    };
  } else {
    const identityLabelled = values[COSIGN_IDENTITY_LABEL] || values[COSIGN_IDENTITY_REGEXP_LABEL];
    const issuerLabelled = values[COSIGN_ISSUER_LABEL] || values[COSIGN_ISSUER_REGEXP_LABEL];
    if (identityLabelled || issuerLabelled) {
      material = {
        key: '',
        identity: identityLabelled ? values[COSIGN_IDENTITY_LABEL] : global.identity,
        identityRegexp: identityLabelled
          ? values[COSIGN_IDENTITY_REGEXP_LABEL]
          : policy.identityRegexp,
        issuer: issuerLabelled ? values[COSIGN_ISSUER_LABEL] : global.issuer,
        issuerRegexp: issuerLabelled ? values[COSIGN_ISSUER_REGEXP_LABEL] : policy.issuerRegexp,
      };
    } else {
      material = {
        key: global.key,
        identity: global.identity,
        identityRegexp: policy.identityRegexp,
        issuer: global.issuer,
        issuerRegexp: policy.issuerRegexp,
      };
    }
  }

  return applyUnconfiguredPolicy(material, policy, warnings);
}
