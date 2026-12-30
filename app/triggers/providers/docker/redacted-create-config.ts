const REDACTED = '<redacted>';

function findRedactedFields(value: unknown, path = ''): string[] {
  if (typeof value === 'string') {
    const envSeparator = value.indexOf('=');
    const isRedactedEnv =
      path.startsWith('Env[') && envSeparator > 0 && value.slice(envSeparator + 1) === REDACTED;
    const isRedactedBind = path.startsWith('HostConfig.Binds[') && value.startsWith(`${REDACTED}:`);
    return value === REDACTED || isRedactedEnv || isRedactedBind ? [path] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry, index) => findRedactedFields(entry, `${path}[${index}]`));
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, entry]) =>
      findRedactedFields(entry, path ? `${path}.${key}` : key),
    );
  }
  return [];
}

export class RedactedCreateConfigError extends Error {}

/**
 * Refuse a create payload holding values a Docker socket proxy replaced with
 * `<redacted>`. The error names fields, never values.
 */
export function assertVisibleCreateConfig(payload: unknown, containerName: string): void {
  // Podman reports LogConfig.Path, which Docker does not take as a create option.
  const fields = findRedactedFields(payload).filter(
    (field) => field !== 'HostConfig.LogConfig.Path',
  );
  if (fields.length > 0) {
    throw new RedactedCreateConfigError(
      `Cannot recreate container ${containerName}. The Docker proxy hides values Drydock needs in ${fields.join(', ')}. See the socket proxy guide at https://getdrydock.com/docs/guides/socket-proxy.`,
    );
  }
}
