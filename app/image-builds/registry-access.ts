/**
 * Which configured registry login belongs to a host. A build's FROM lines, a Git
 * repository's Dockerfile and a push request all name hosts Drydock must not
 * trust, so a login is only ever matched to the exact host and port it is
 * configured for. The provider `match()` methods are looser than that.
 */
import { cleanRegistryUrl } from '../registries/image-reference.js';
import { HUB_DOMAIN, HUB_HOSTS, parseAuthority, parseReference } from './reference.js';

export interface RegistryComponent {
  type: string;
  name: string;
  agent?: string;
  configuration?: unknown;
  getId(): string;
  getInstanceHost?(): string | undefined;
  getAuthPull?(target?: { registryUrl?: unknown }): Promise<RegistryAuth | undefined>;
  normalizeImage?(image: any): any;
  getImageManifestDigest?(image: any): Promise<{ digest?: string; indexDigest?: string } & object>;
}

export interface RegistryAuth {
  username?: string;
  password?: string;
}

export interface RegistryLogin {
  username: string;
  password: string;
}

const CREDENTIAL_KEYS = [
  'login',
  'password',
  'auth',
  'token',
  'username',
  'accesskeyid',
  'secretaccesskey',
  'clientid',
  'clientsecret',
  'clientemail',
  'privatekey',
  'apikey',
  'secretkey',
];

/** Providers whose host is whatever their `url` setting names, with their default. */
const URL_PROVIDERS: Readonly<Record<string, string | undefined>> = {
  artifactory: undefined,
  codeberg: 'https://codeberg.org',
  custom: undefined,
  forgejo: undefined,
  gitea: undefined,
  gitlab: 'https://registry.gitlab.com',
  harbor: undefined,
  mau: 'https://dock.mau.dev',
  nexus: undefined,
  proget: undefined,
};

const FIXED_HOSTS: Readonly<Record<string, string>> = {
  dhi: 'dhi.io',
  docr: 'registry.digitalocean.com',
  elastic: 'docker.elastic.co',
  ghcr: 'ghcr.io',
  hub: HUB_DOMAIN,
  lscr: 'lscr.io',
  quay: 'quay.io',
  trueforge: 'oci.trueforge.org',
};

/**
 * Providers with no single host. Each pattern only covers names the vendor
 * itself serves registries on, never a domain that also hosts customer content.
 */
const HOST_FAMILIES: Readonly<Record<string, RegExp>> = {
  alicr: /^registry(?:-intl)?\.(?:cn|ap|eu|us|me)-[a-z0-9-]+\.aliyuncs\.com$/,
  gar: /^[a-z0-9-]+-docker\.pkg\.dev$/,
  gcr: /^(?:(?:us|eu|asia)\.)?gcr\.io$/,
  ibmcr: /^(?:[a-z0-9-]+\.)?icr\.io$/,
  ocir: /^[a-z0-9-]+\.ocir\.io$/,
  scaleway: /^rg\.[a-z0-9-]+\.scw\.cloud$/,
};

function getConfiguration(component: RegistryComponent): Record<string, unknown> {
  return component.configuration !== null && typeof component.configuration === 'object'
    ? (component.configuration as Record<string, unknown>)
    : {};
}

export function hasCredentials(component: RegistryComponent): boolean {
  const configuration = getConfiguration(component);
  return CREDENTIAL_KEYS.some(
    (key) => typeof configuration[key] === 'string' && configuration[key] !== '',
  );
}

interface UrlScope {
  authority: string;
  path: string;
}

function getUrlScope(component: RegistryComponent): UrlScope | undefined {
  const configured = getConfiguration(component).url ?? URL_PROVIDERS[component.type];
  if (typeof configured !== 'string' || configured === '') {
    return undefined;
  }
  try {
    const url = new URL(/^https?:\/\//i.test(configured) ? configured : `https://${configured}`);
    const authority = parseAuthority(url.host);
    const path = cleanRegistryUrl(url.pathname)
      .replace(/^\/+|\/+$/g, '')
      .replace(/^v2$/, '');
    return authority === undefined ? undefined : { authority, path };
  } catch {
    return undefined;
  }
}

/** The one host a component serves, when its configuration pins one. */
export function getFixedHost(component: RegistryComponent): string | undefined {
  if (component.type in URL_PROVIDERS) {
    return getUrlScope(component)?.authority;
  }
  if (component.type === 'ecr' || component.type === 'acr') {
    const host = component.getInstanceHost?.();
    return typeof host === 'string' ? parseAuthority(host) : undefined;
  }
  return Object.hasOwn(FIXED_HOSTS, component.type) ? FIXED_HOSTS[component.type] : undefined;
}

/** The path a path-scoped registry is limited to, or '' for a whole host. */
export function getPathScope(component: RegistryComponent): string {
  return component.type in URL_PROVIDERS ? (getUrlScope(component)?.path ?? '') : '';
}

export function ownsAuthority(component: RegistryComponent, requested: string): boolean {
  const authority = parseAuthority(requested);
  if (authority === undefined) {
    return false;
  }
  const family = Object.hasOwn(HOST_FAMILIES, component.type)
    ? HOST_FAMILIES[component.type]
    : undefined;
  if (family) {
    return family.test(authority);
  }
  const canonical = HUB_HOSTS.has(authority) ? HUB_DOMAIN : authority;
  return getFixedHost(component) === canonical;
}

export type CredentialOwner =
  | { component: RegistryComponent }
  | { refused: 'none' | 'ambiguous' | 'path-scoped' };

/** The single configured login for a host, or why none may be offered. */
export function findCredentialOwner(
  components: readonly RegistryComponent[],
  authority: string,
): CredentialOwner {
  const owners = components.filter(
    (component) =>
      !component.agent && hasCredentials(component) && ownsAuthority(component, authority),
  );
  if (owners.length === 0) {
    return { refused: 'none' };
  }
  if (owners.length > 1) {
    return { refused: 'ambiguous' };
  }
  return getPathScope(owners[0]) === '' ? { component: owners[0] } : { refused: 'path-scoped' };
}

export async function getLogin(
  component: RegistryComponent,
  host: string,
): Promise<RegistryLogin | undefined> {
  const auth = await component.getAuthPull?.({ registryUrl: `https://${host}` });
  return typeof auth?.password === 'string' && auth.password !== ''
    ? { username: auth.username ?? '', password: auth.password }
    : undefined;
}

/** The registries a push can name: every controller-side login. */
export function listPushRegistries(components: readonly RegistryComponent[]) {
  return components
    .filter((component) => !component.agent && hasCredentials(component))
    .map((component) => ({
      id: component.getId(),
      name: component.name,
      host: getFixedHost(component) ?? '',
    }))
    .sort((first, second) => first.id.localeCompare(second.id));
}

export interface PushDestination {
  host: string;
  /** `host/path`, without the tag. */
  repository: string;
  tag: string;
}

/**
 * Where a push to `registry` may go: under its own host, and under its
 * configured path or namespace when it has one. Returns the reason otherwise.
 */
export function resolvePushDestination(
  component: RegistryComponent,
  repository: string,
  tag: string,
): PushDestination | { error: string } {
  const fixedHost = getFixedHost(component);
  const parsed = parseReference(`${repository}:${tag}`);
  if (!parsed || parsed.tag !== tag || parsed.digest !== undefined) {
    return { error: 'The repository and tag are not a valid image reference' };
  }
  const named = repository.split('/')[0];
  const namesHost = parsed.domain !== HUB_DOMAIN || HUB_HOSTS.has(named);
  if (!namesHost && fixedHost === undefined) {
    return { error: 'This registry has no single host, so the repository must start with one' };
  }
  const host = namesHost ? parsed.domain : (fixedHost as string);
  const path = namesHost ? repository.slice(named.length + 1) : repository;
  if (!ownsAuthority(component, host)) {
    return { error: `The destination host ${host} is not served by this registry` };
  }
  const { namespace } = getConfiguration(component);
  const scope =
    getPathScope(component) ||
    (component.type === 'quay' && typeof namespace === 'string' ? namespace : '');
  if (scope !== '' && !path.startsWith(`${scope}/`)) {
    return { error: `The repository must be under ${scope}/ on this registry` };
  }
  return { host, repository: `${host}/${path}`, tag };
}
