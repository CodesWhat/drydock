import parse from '../util/parse-image-name.js';

export const HUB_DOMAIN = 'docker.io';
export const HUB_HOSTS: ReadonlySet<string> = new Set([
  HUB_DOMAIN,
  'index.docker.io',
  'registry-1.docker.io',
]);

export const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;

const AUTHORITY =
  /^(\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?)(?::([1-9][0-9]{0,4}))?$/;

/**
 * A bare registry authority, the form BuildKit asks credentials for: host and
 * optional port, nothing else. Returns `undefined` for anything malformed.
 */
export function parseAuthority(value: string): string | undefined {
  const authority = AUTHORITY.exec(value.toLowerCase());
  if (!authority || Number(authority[2] ?? 1) > 65535) {
    return undefined;
  }
  return authority[0];
}

export interface Reference {
  /** `docker.io` when the reference names no host. */
  domain: string;
  repository: string;
  tag?: string;
  digest?: string;
}

/**
 * A reference in one spelling, so `nginx`, `library/nginx:latest` and
 * `index.docker.io/library/nginx:latest` compare equal.
 */
export function parseReference(value: string): Reference | undefined {
  const parsed = parse(value);
  if (parsed.path === undefined) {
    return undefined;
  }
  const written = (parsed.domain ?? HUB_DOMAIN).toLowerCase();
  const domain = HUB_HOSTS.has(written) ? HUB_DOMAIN : written;
  const repository =
    domain === HUB_DOMAIN && !parsed.path.includes('/') ? `library/${parsed.path}` : parsed.path;
  const tag = parsed.tag ?? (parsed.digest === undefined ? 'latest' : undefined);
  return {
    domain,
    repository,
    ...(tag === undefined ? {} : { tag }),
    ...(parsed.digest === undefined ? {} : { digest: parsed.digest }),
  };
}

export function formatReference(reference: Reference): string {
  const tag = reference.tag === undefined ? '' : `:${reference.tag}`;
  const digest = reference.digest === undefined ? '' : `@${reference.digest}`;
  return `${reference.domain}/${reference.repository}${tag}${digest}`;
}

export function canonicalName(value: string): string | undefined {
  const reference = parseReference(value);
  return reference && formatReference(reference);
}

/** Whether two spellings name the same repository, whatever their tag or digest. */
export function sameRepository(first: string, second: string): boolean {
  const left = parseReference(first);
  const right = parseReference(second);
  return (
    left !== undefined && left.domain === right?.domain && left.repository === right.repository
  );
}
